#!/bin/bash
# Build a validated release image from a git revision and stage it under the
# live deployment directory. Does not touch the running containers.
#
# Usage: build-release.sh --repository DIR [options] [revision]
#   --repository DIR      git repository to export from (required; the script
#                         is copied into each release, so its own location is
#                         not a repository)
#   revision              git ref to release; defaults to origin/main's commit
#   --deployment DIR      deployment directory (default /opt/robinhood-rs-live)
#   --base-image IMAGE    runtime image to layer onto (default: the image the
#                         running daemon uses)
set -euo pipefail
umask 077

deployment=/opt/robinhood-rs-live
base_image=
repository=
revision=
while [[ $# -gt 0 ]]; do
  case $1 in
    --deployment) deployment=$2; shift 2 ;;
    --base-image) base_image=$2; shift 2 ;;
    --repository) repository=$2; shift 2 ;;
    -*) printf 'unknown option %s\n' "$1" >&2; exit 2 ;;
    *) test -z "$revision"; revision=$1; shift ;;
  esac
done
test -n "$repository"
git -C "$repository" rev-parse --git-dir >/dev/null
test -d "$deployment"
daemon=$(docker ps --filter "name=^$(basename -- "$deployment")-rbh-daemon-" --format '{{.Names}}' | head -1)
test -n "$daemon"
if [[ -z $base_image ]]; then base_image=$(docker inspect "$daemon" --format '{{.Config.Image}}'); fi
docker image inspect "$base_image" >/dev/null
if [[ -z $revision ]]; then revision=$(git -C "$repository" rev-parse origin/main); fi
revision=$(git -C "$repository" rev-parse --verify "$revision^{commit}")
short=${revision:0:12}
release=$deployment/releases/$revision
test ! -e "$release"

mkdir "$release"
git -C "$repository" archive "$revision" | tar -x -C "$release"
printf '%s\n' "$revision" > "$release/REVISION"
cp -p "$repository/packaging/live/"{cutover.sh,verify-image.sh,verify-live.py} "$release/"

cd "$release"
docker build --target console -t "robinhood-rs:console-main-$short" \
  --label "org.opencontainers.image.revision=$revision" \
  --label "org.opencontainers.image.source=https://github.com/JayTsu-sh/robinhood-rs" \
  -f dev/compose/Dockerfile . > console-build.log 2>&1 ||
  { tail -20 console-build.log; exit 1; }
# rbh is the binary name; the package that builds it is rbh-cli.
cargo build --locked --release -p robinhood-rs -p rbh-cli > rust-build.log 2>&1 ||
  { tail -20 rust-build.log; exit 1; }
target=$(cargo metadata --format-version 1 --no-deps |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')
mkdir cached-runtime
cp -p "$target/release/robinhood" "$target/release/rbh" crates/rbh-entry-store/schema.sql cached-runtime/
cat > cached-runtime/Dockerfile <<EOF
FROM robinhood-rs:console-main-$short AS console
FROM $base_image
RUN rm -r -- /usr/share/robinhood/console
COPY robinhood /usr/sbin/robinhood
COPY rbh /usr/bin/rbh
COPY schema.sql /usr/share/robinhood/schema.sql
COPY --from=console /web/dist/ /usr/share/robinhood/console/
RUN ldd /usr/sbin/robinhood > /tmp/robinhood-ldd && ! grep -F 'not found' /tmp/robinhood-ldd && rm /tmp/robinhood-ldd && LD_BIND_NOW=1 /usr/bin/lfs --version
EOF
docker build -t "robinhood-rs:live-main-$short" \
  --label "org.opencontainers.image.revision=$revision" \
  --label "org.opencontainers.image.source=https://github.com/JayTsu-sh/robinhood-rs" \
  cached-runtime > runtime-build.log 2>&1 ||
  { tail -20 runtime-build.log; exit 1; }

./verify-image.sh > preflight.log 2>&1 ||
  { tail -25 preflight.log; exit 1; }
tail -1 preflight.log
docker image inspect "robinhood-rs:live-main-$short" --format '{{.Id}}' > preflight-image-id
printf 'Release staged: %s\nImage: robinhood-rs:live-main-%s\nNext: cd %s && ./cutover.sh robinhood-rs:live-main-%s\n' \
  "$release" "$short" "$release" "$short"
