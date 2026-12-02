#!/bin/bash
set -euo pipefail
release=$(cd -- "$(dirname -- "$0")" && pwd)
revision=$(<"$release/REVISION")
image=${1:-robinhood-rs:live-main-${revision:0:12}}
test "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$revision"
scratch=$(mktemp -d /tmp/rbh-image-preflight.XXXXXXXX)
project=rbh-image-preflight-$BASHPID
db=$project-db
umask 077
mapfile -t ports < <(python3 - <<'PY'
from socket import socket
sockets = [socket() for _ in range(3)]
for sock in sockets:
    sock.bind(('127.0.0.1', 0))
    print(sock.getsockname()[1])
PY
)
db_port=${ports[0]}
daemon_port=${ports[1]}
gateway_port=${ports[2]}
mkdir "$scratch/config"
cat > "$scratch/compose.env" <<EOF
RBH_DATABASE_URL=mysql://root@127.0.0.1:$db_port/fixture?ssl-mode=disabled
RBH_CONTAINER_CONFIG_DIR=$scratch/config
RBH_CONTAINER_IMAGE=$image
RBH_LISTEN_ADDR=127.0.0.1:$daemon_port
RBH_CONSOLE_OBSERVER_ID=$project
RBH_CONSOLE_HTTP_LISTEN=127.0.0.1:$gateway_port
RBH_CONSOLE_HTTP_HOST=127.0.0.1
RBH_CONSOLE_TRUSTED_CIDR=127.0.0.1/32
EOF
compose() {
  docker compose --project-name "$project" --env-file "$scratch/compose.env" \
    --file "$release/packaging/docker/compose.yml" --file "$release/packaging/docker/compose.console.yml" "$@"
}
cleanup() {
  local status=$?
  if (( status != 0 )); then compose ps; fi
  compose down --volumes --timeout 10 >/dev/null 2>&1 || true
  docker rm -f "$db" >/dev/null 2>&1 || true
  if (( status == 0 )); then rm -r -- "$scratch"; else printf 'Preflight artifacts %s\n' "$scratch" >&2; fi
}
trap cleanup EXIT
docker run --rm -d --name "$db" --network host --tmpfs /var/lib/mysql \
  -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=1 -e MARIADB_DATABASE=fixture mariadb:11 \
  --bind-address=127.0.0.1 --port="$db_port" >/dev/null
sql() { docker exec -i "$db" mariadb --skip-ssl -uroot "$@"; }
for n in {1..45}; do
  if sql --protocol=tcp -h127.0.0.1 --port="$db_port" -e 'SELECT 1' >/dev/null 2>&1; then break; fi
  [[ $n != 45 ]]
  sleep 1
done
sql fixture < "$release/crates/rbh-entry-store/schema.sql"
compose up -d --no-build --pull never rbh-daemon console-gateway
base=http://127.0.0.1:$gateway_port
loopback=http://127.0.0.1:$daemon_port
for n in {1..30}; do
  if curl --noproxy '*' -fsS --max-time 2 "$base/api/health" 2>/dev/null | jq -e '.status=="ok"' >/dev/null; then break; fi
  [[ $n != 30 ]]
  sleep 1
done
curl --noproxy '*' -fsS --max-time 5 "$base/console/" > "$scratch/console.html"
grep -q '/console/umi\.' "$scratch/console.html"
payload='{"clusterName":"Preflight","mount":{"type":"managed","filesystem":"testfs","mgsNids":"192.0.2.1@tcp","mountNow":false}}'
status() { curl --noproxy '*' -sS --max-time 5 -o "$scratch/body" -w '%{http_code}' "$@"; }
[[ $(status "$loopback/api/filesystems/management" --json "$payload") == 405 ]]
[[ $(status "$base/api/filesystems/management" -H 'Origin: http://different.invalid' --json "$payload") == 403 ]]
[[ $(status "$base/api/filesystems/management" -H "Origin: $base" --json "$payload") == 201 ]]
preflight_id=$(jq -er '.id' "$scratch/body")
curl --noproxy '*' -fsS --max-time 5 "$base/api/filesystems/management" | jq -e --arg id "$preflight_id" 'any(.resources[]; .id==$id and .cluster.name=="Preflight")' >/dev/null
seeds=$(sql --batch --skip-column-names fixture <<SQL
SET @definition = '{"metadata":{"name":"preflight-policy"},"spec":{"target":{"filesystem":"${preflight_id}"}}}';
INSERT INTO policies (name, definition, enabled, revision) VALUES ('preflight-policy', @definition, TRUE, 1);
SET @policy = LAST_INSERT_ID();
INSERT INTO policy_revisions (policy_id, revision, definition) VALUES (@policy, 1, @definition);
INSERT INTO policy_runs (policy_id, revision, state) VALUES (@policy, 1, 'paused');
SELECT @policy, LAST_INSERT_ID();
SQL
)
read -r policy run <<<"$seeds"
policy_url="$base/api/policies/$policy"
[[ $(status "$policy_url" -X DELETE -H 'Origin: http://different.invalid') == 403 ]]
delete_status=$(status "$policy_url" -X DELETE -H "Origin: $base" -H 'If-Match: "1"')
if [[ $delete_status != 409 ]]; then
  printf 'Expected HTTP 409 when deleting a policy with an active run through the gateway, got %s.\n' "$delete_status" >&2
  exit 1
fi
jq -e --arg run "$run" '.activeRunIdExact == $run' "$scratch/body" >/dev/null
[[ $(status "$base/api/runs/$run/control" -H "Origin: $base" --json '{"action":"cancel"}') == 204 ]]
[[ $(status "$policy_url" -X DELETE -H "Origin: $base" -H 'If-Match: "1"') == 204 ]]
[[ $(status "$policy_url") == 404 ]]
[[ $(status "$policy_url/revisions/1") == 200 ]]
[[ $(status "$base/api/filesystems/management/$preflight_id" -H "Origin: $base" --json '{"action":"unmount_and_remove"}') == 204 ]]
curl --noproxy '*' -fsS --max-time 5 "$base/api/filesystems/management" | jq -e --arg id "$preflight_id" 'all(.resources[]; .id!=$id)' >/dev/null
python3 - "$gateway_port" <<'PY'
import http.client, sys
from contextlib import closing
with closing(http.client.HTTPConnection('127.0.0.1', int(sys.argv[1]), timeout=5)) as connection:
    connection.request('GET', '/api/filesystems/events')
    with connection.getresponse() as stream:
        assert stream.status == 200, stream.status
        assert stream.headers.get_content_type() == 'text/event-stream'
        assert stream.readline().strip() == b': connected'
PY
printf 'Image %s passed packaged UI, tokenless HTTP writes, policy deletion, request controls, and SSE.\n' "$image"
