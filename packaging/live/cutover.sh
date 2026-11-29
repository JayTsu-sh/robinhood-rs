#!/bin/bash
# Cut the live deployment over to a validated release image.
#
# Usage: cutover.sh IMAGE [--deployment DIR] [--filesystem ID]
#
# Preconditions (checked, aborts otherwise):
#   - IMAGE carries the org.opencontainers.image.revision label matching REVISION
#     and the image id recorded by verify-image.sh (preflight-image-id).
#   - The deployment is idle: no enabled policies, no active runs/operations,
#     no running scans.
#   - The filesystem's Lustre mount exists inside the running daemon container.
#
# What it does, in order:
#   1. Checkpoint .env, host.yml, deploy-compose, compose.yml, the previous
#      release's packaging/docker files, and a catalog dump; tag the old image
#      as robinhood-rs:live-rollback-<id>.
#   2. Set RBH_LUSTRE_MANAGED_ROOT in host.yml to the managed root.
#   3. Stop the daemon, rewrite stored mount paths from the old managed root
#      to the new one, recreate daemon and console-gateway on the new image,
#      and remount Lustre under the new root inside the new container.
#   4. Verify health, gateway behaviour (verify-live.py), API mount state and
#      database rows; then point .env and deploy-compose at the new release.
# Any failed verification rolls everything back (containers, paths, configs).
set -euo pipefail
umask 077
release=$(cd -- "$(dirname -- "$0")" && pwd)
revision=$(<"$release/REVISION")
image=${1:?validated release image required}
shift
deployment=/opt/robinhood-rs-live
filesystem=lustre
while [[ $# -gt 0 ]]; do
  case $1 in
    --deployment) deployment=$2; shift 2 ;;
    --filesystem) filesystem=$2; shift 2 ;;
    *) printf 'unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
done
project=$(basename -- "$deployment")
daemon=$project-rbh-daemon-1
gateway=$project-console-gateway-1
database=$project-mariadb-1
daemon_env=$(docker inspect "$daemon" --format '{{range .Config.Env}}{{println .}}{{end}}')
observer=$(sed -n 's/^RBH_CONSOLE_OBSERVER_ID=//p' <<<"$daemon_env")
listen_addr=$(sed -n 's/^RBH_LISTEN_ADDR=//p' <<<"$daemon_env")
test -n "$observer"
test -n "$listen_addr"
loopback=http://$listen_addr

exec 9>"$deployment/.cutover.lock"
flock -n 9
image_id=$(docker image inspect "$image" --format '{{.Id}}')
test "$image_id" = "$(<"$release/preflight-image-id")"
test "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$revision"
previous_revision=$(docker inspect "$daemon" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')
test -n "$previous_revision"
old_image_id=$(docker inspect "$daemon" --format '{{.Image}}')
old_daemon_id=$(docker inspect "$daemon" --format '{{.Id}}')
old_gateway_id=$(docker inspect "$gateway" --format '{{.Id}}')
old_db_id=$(docker inspect "$database" --format '{{.Id}}')
old_db_started=$(docker inspect "$database" --format '{{.State.StartedAt}}')
test "$old_image_id" != "$image_id"
test "$(docker inspect "$database" --format '{{.State.Health.Status}}')" = healthy
repository=$deployment/releases/$previous_revision
test -f "$repository/packaging/docker/compose.yml"

# The managed root the running daemon uses, and the root the new deployment
# will use: host.yml overrides the release's compose.yml, mirroring the
# compose file order used below.
old_root=$(sed -n 's/^RBH_LUSTRE_MANAGED_ROOT=//p' <<<"$daemon_env")
new_root=$(sed -n 's/^ *RBH_LUSTRE_MANAGED_ROOT: *//p' "$deployment/host.yml")
if [[ -z $new_root ]]; then
  new_root=$(sed -n 's/^ *- *RBH_LUSTRE_MANAGED_ROOT=//p' "$release/packaging/docker/compose.yml")
fi
test -n "$old_root"
test -n "$new_root"
old_mount_path=$old_root/$filesystem
new_mount_path=$new_root/$filesystem

gateway_env=$(docker inspect "$gateway" --format '{{range .Config.Env}}{{println .}}{{end}}')
gateway_host=$(sed -n 's/^RBH_CONSOLE_HTTP_HOST=//p' <<<"$gateway_env")
gateway_port=$(sed -n 's/^RBH_CONSOLE_HTTP_LISTEN=.*:\([0-9]*\)$/\1/p' <<<"$gateway_env")
test -n "$gateway_host"
test -n "$gateway_port"
gateway_url=http://$gateway_host:$gateway_port

sql() {
  docker exec "$database" sh -ec 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD"; export MYSQL_PWD; exec mariadb -uroot --batch --skip-column-names "$MARIADB_DATABASE" -e "$1"' sh "$1"
}
check_idle() {
  test "$(sql "SELECT (SELECT COUNT(*) FROM policies WHERE enabled) + (SELECT COUNT(*) FROM policy_runs WHERE state IN ('queued','running','paused','awaiting_approval')) + (SELECT COUNT(*) FROM policy_operations WHERE pending_fid IS NOT NULL);")" = 0
  curl --noproxy '*' -fsS --max-time 5 "$loopback/api/scans?filesystem=$filesystem" |
    jq -e 'all(.[]; .state != "running")' >/dev/null
}
check_idle
test "$(docker exec "$daemon" findmnt -rn -t lustre -o TARGET)" = "$old_mount_path"
source=$(docker exec "$daemon" findmnt --mountpoint "$old_mount_path" -n -o SOURCE)
options=$(docker exec "$daemon" findmnt --mountpoint "$old_mount_path" -n -o OPTIONS)
test -n "$source"
curl --noproxy '*' -fsS --max-time 5 "$loopback/api/filesystems/management" |
  jq -e --arg id "$filesystem" --arg path "$old_mount_path" --arg source "$source" \
    'any(.resources[]; .id==$id and .path==$path and .source==$source)' >/dev/null
curl --noproxy '*' -fsS --max-time 5 "$gateway_url/api/filesystems/detail?filesystem=$filesystem" |
  jq -e '.mountStatus=="mounted" and .tieringAvailable' >/dev/null

backup=$(mktemp -d "$deployment/checkpoint-${revision:0:7}.XXXXXXXX")
install -d -m 0700 "$backup/packaging/docker"
cp -p "$deployment/.env" "$deployment/host.yml" "$deployment/deploy-compose" "$backup/"
if [[ -f $deployment/compose.yml ]]; then cp -p "$deployment/compose.yml" "$backup/"; fi
cp -p "$repository/packaging/docker/"{compose.yml,compose.console.yml,console.conf.template} "$backup/packaging/docker/"
rollback_tag=robinhood-rs:live-rollback-${old_image_id:7:12}
docker tag "$old_image_id" "$rollback_tag"
printf 'Rollback snapshot %s and image %s\n' "$backup" "$rollback_tag"
docker exec "$database" sh -ec 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD"; export MYSQL_PWD; exec mariadb-dump -uroot --single-transaction --quick --skip-lock-tables --databases "$MARIADB_DATABASE"' |
  gzip -1 > "$backup/catalog.sql.gz"
gzip -t "$backup/catalog.sql.gz"
test -s "$backup/catalog.sql.gz"

set_host_root() {
  python3 - "$deployment/host.yml" "$1" <<'PY'
import os, sys, tempfile
from pathlib import Path
path, root = Path(sys.argv[1]), sys.argv[2]
lines = path.read_text().splitlines(keepends=True)
matches = [i for i, line in enumerate(lines) if line.strip().startswith('RBH_LUSTRE_MANAGED_ROOT:')]
assert len(matches) <= 1, matches
if matches:
    i = matches[0]
    indent = lines[i][:len(lines[i]) - len(lines[i].lstrip())]
    lines[i] = f'{indent}RBH_LUSTRE_MANAGED_ROOT: {root}\n'
else:
    # host.yml has no override yet; add one under rbh-daemon.environment so the
    # new root survives future releases whose compose default may differ.
    env = [i for i, line in enumerate(lines) if line.strip() == 'environment:']
    assert env, 'host.yml has no environment block to add the managed root to'
    i = env[0]
    indent = lines[i][:len(lines[i]) - len(lines[i].lstrip())]
    lines.insert(i + 1, f'{indent}  RBH_LUSTRE_MANAGED_ROOT: {root}\n')
with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as new:
    os.fchmod(new.fileno(), path.stat().st_mode & 0o777)
    new.write(''.join(lines))
os.replace(new.name, path)
PY
}
compose() {
  local basedir=$1 envfile=$2 override=$3 tag=$4
  shift 4
  RBH_CONTAINER_IMAGE="$tag" timeout 150 docker compose --project-name "$project" --env-file "$envfile" \
    --file "$basedir/packaging/docker/compose.yml" \
    --file "$basedir/packaging/docker/compose.console.yml" --file "$override" "$@"
}
fresh() { compose "$release" "$deployment/.env" "$deployment/host.yml" "$image" "$@"; }
previous() { compose "$backup" "$backup/.env" "$backup/host.yml" "$rollback_tag" "$@"; }
fresh config --format json | jq -e --arg image "$image" --arg root "$new_root" '
  .services["rbh-daemon"].image == $image and
  (.services["rbh-daemon"].environment | .RBH_LUSTRE_MANAGED_ROOT == $root and
    .RBH_TRUSTED_GATEWAY_WRITES == "true" and .RBH_POLICY_WRITERS_FILE == "" and
    .RBH_TRUSTED_GATEWAY_SOCKET == "/run/rbh-gateway/daemon.sock") and
  any(.services["console-gateway"].volumes[]; .source == "console_gateway_run" and .read_only == true)
' >/dev/null
old_settings=$(docker inspect "$daemon" | jq -c '.[0].Config.Env | map(select(startswith("RBH_DATABASE_URL=") or startswith("RBH_FILESYSTEMS_JSON="))) | sort')
new_settings=$(fresh config --format json | jq -c '.services["rbh-daemon"].environment | to_entries | map(select(.key == "RBH_DATABASE_URL" or .key == "RBH_FILESYSTEMS_JSON") | "\(.key)=\(.value)") | sort')
test "$old_settings" = "$new_settings"

rewrite_paths() {
  local from=$1 to=$2
  sql "START TRANSACTION;
UPDATE console_lustre_resources
   SET metadata = JSON_SET(metadata, '\$.path', CONCAT('$to', SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(metadata, '\$.path')), CHAR_LENGTH('$from') + 1)))
 WHERE observer_id = '$observer' AND filesystem_id = '$filesystem'
   AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '\$.path')) LIKE CONCAT('$from', '/%');
SELECT ROW_COUNT();
UPDATE filesystems SET mount_path = CONCAT('$to', SUBSTRING(mount_path, CHAR_LENGTH('$from') + 1))
 WHERE id = '$filesystem' AND mount_path LIKE CONCAT('$from', '/%');
SELECT ROW_COUNT();
UPDATE filesystem_resource_snapshots SET observation = REPLACE(observation, '$from/', '$to/')
 WHERE observer_id = '$observer' AND filesystem_id = '$filesystem' AND observation LIKE CONCAT('%$from/%');
SELECT ROW_COUNT();
SELECT (SELECT COUNT(*) FROM console_lustre_resources WHERE observer_id = '$observer' AND filesystem_id = '$filesystem' AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '\$.path')) LIKE CONCAT('$to', '/%')),
       (SELECT COUNT(*) FROM filesystems WHERE id = '$filesystem' AND mount_path LIKE CONCAT('$to', '/%')),
       (SELECT COUNT(*) FROM filesystem_resource_snapshots WHERE observer_id = '$observer' AND filesystem_id = '$filesystem' AND observation LIKE CONCAT('%$to/%') AND observation NOT LIKE CONCAT('%$from/%'));
COMMIT;"
}

restore_mount() {
  local mount_path=$1 n
  for n in {1..30}; do
    if docker exec "$daemon" true >/dev/null 2>&1; then break; fi
    [[ $n != 30 ]] || return 1
    sleep 1
  done
  if ! docker exec "$daemon" findmnt --mountpoint "$mount_path" -n >/dev/null; then
    docker exec "$daemon" mkdir -p -- "$mount_path" || return 1
    docker exec "$daemon" timeout 45 mount -t lustre -o rw,nosuid,nodev,flock,nouser_xattr -- "$source" "$mount_path" || return 1
  fi
  test "$(docker exec "$daemon" findmnt --mountpoint "$mount_path" -n -o SOURCE)" = "$source" &&
    test "$(docker exec "$daemon" findmnt --mountpoint "$mount_path" -n -o OPTIONS)" = "$options"
}

await_health() {
  local n
  for n in {1..30}; do
    if curl --noproxy '*' -fsS --max-time 2 "$gateway_url/api/health" 2>/dev/null | jq -e '.status=="ok"' >/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

restore_configs() {
  cp -p "$backup/host.yml" "$backup/.env" "$backup/deploy-compose" "$deployment/"
  if [[ -f $backup/compose.yml ]]; then cp -p "$backup/compose.yml" "$deployment/"; fi
  return 0
}

changed=0
finished=0
rollback_if_needed() {
  local status=$?
  if (( changed && ! finished )); then
    printf 'Cutover did not verify. Rolling back application containers and mount paths.\n' >&2
    if { [[ $old_root == "$new_root" ]] || rewrite_paths "$new_root" "$old_root" >/dev/null; } &&
      previous up -d --force-recreate --no-deps --no-build --pull never rbh-daemon console-gateway &&
      restore_mount "$old_mount_path" && await_health &&
      timeout 90 python3 "$release/verify-live.py" "$gateway_host" "$gateway_port" rollback "$filesystem"; then
      restore_configs
      printf 'Previous image, gateway, configuration and external mount restored.\n' >&2
    else
      printf 'Rollback verification failed. Checkpoint: %s\n' "$backup" >&2
    fi
    if (( status == 0 )); then status=1; fi
  fi
  exit "$status"
}
trap rollback_if_needed EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

test "$(docker inspect "$daemon" --format '{{.Id}}')" = "$old_daemon_id"
test "$(docker inspect "$gateway" --format '{{.Id}}')" = "$old_gateway_id"
check_idle
changed=1
if [[ $old_root != "$new_root" ]]; then set_host_root "$new_root"; fi
fresh stop rbh-daemon
if [[ $old_root != "$new_root" ]]; then
  out=$(rewrite_paths "$old_root" "$new_root")
  test "$out" = $'1\n1\n1\n1\t1\t1'
fi
fresh up -d --force-recreate --no-deps --no-build --pull never rbh-daemon console-gateway
restore_mount "$new_mount_path"
await_health
test "$(docker inspect "$daemon" --format '{{.Image}}')" = "$image_id"
test "$(docker inspect "$gateway" --format '{{.Id}}')" != "$old_gateway_id"
test "$(docker inspect "$database" --format '{{.Id}}')" = "$old_db_id"
test "$(docker inspect "$database" --format '{{.State.StartedAt}}')" = "$old_db_started"
test "$(docker inspect "$database" --format '{{.State.Health.Status}}')" = healthy
test "$(docker inspect "$daemon" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -Fx "RBH_LUSTRE_MANAGED_ROOT=$new_root")" = "RBH_LUSTRE_MANAGED_ROOT=$new_root"
test "$(docker exec "$daemon" findmnt -rn -t lustre -o TARGET)" = "$new_mount_path"
docker exec "$daemon" test -S /run/rbh-gateway/daemon.sock
docker exec "$gateway" test -S /run/rbh-gateway/daemon.sock
timeout 90 python3 "$release/verify-live.py" "$gateway_host" "$gateway_port" new "$filesystem"
curl --noproxy '*' -fsS --max-time 5 "$loopback/api/filesystems/management" |
  jq -e --arg id "$filesystem" --arg path "$new_mount_path" --arg source "$source" \
    'any(.resources[]; .id==$id and .path==$path and .source==$source and .mounted==true)' >/dev/null
test "$(sql "SELECT mount_path FROM filesystems WHERE id = '$filesystem';")" = "$new_mount_path"

python3 - "$deployment" "$release" "$image" <<'PY'
from pathlib import Path
import os
import sys
import tempfile
root, release, image = sys.argv[1:]
root = Path(root)

def replace(path, transform, mode):
    before = path.read_text()
    after = transform(before)
    assert after != before, path
    with tempfile.NamedTemporaryFile(mode='w', dir=root, delete=False) as new:
        os.fchmod(new.fileno(), mode)
        new.write(after)
    os.replace(new.name, path)

def update_line(prefix, value):
    def transform(text):
        lines = text.splitlines(keepends=True)
        matches = [i for i, line in enumerate(lines) if line.startswith(prefix)]
        assert len(matches) == 1, (prefix, matches)
        lines[matches[0]] = value
        return ''.join(lines)
    return transform

replace(root / '.env', update_line('RBH_CONTAINER_IMAGE=', f'RBH_CONTAINER_IMAGE={image}\n'), 0o600)
replace(root / 'deploy-compose', update_line('repository_dir=', f'repository_dir={release}\n'), 0o700)
PY
"$deployment/deploy-compose" config --images | grep -Fx "$image" >/dev/null
finished=1
printf 'Activated %s (%s) with mount path %s and retained existing MariaDB. Checkpoint: %s\n' "$revision" "$image_id" "$new_mount_path" "$backup"
