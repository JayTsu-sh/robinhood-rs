# Live Compose deployment

Release scripts for a rootful Docker Compose deployment on a Lustre client
node, as described in the root README's "Deploy a container that mounts
Lustre". The deployment directory (default `/opt/robinhood-rs-live`) holds the
state; this directory holds the procedure.

```
<deployment>/
├── .env                  # image tag, database URL, observer ID, console address
├── host.yml              # deployment overrides (MariaDB, daemon init)
├── deploy-compose        # docker compose wrapper pinned to the active release
├── compose.yml           # optional legacy override file (not used by deploy-compose)
├── releases/<full-sha>/  # one exported git revision per release
│   ├── REVISION, preflight-image-id
│   ├── console-build.log, rust-build.log, runtime-build.log, preflight.log
│   ├── cutover.sh, verify-image.sh, verify-live.py
│   └── cached-runtime/   # binaries + Dockerfile that assembled the image
└── checkpoint-<sha>.<rand>/  # configs + catalog dump taken before each cutover
```

Images are tagged `robinhood-rs:live-main-<sha12>` and labelled with
`org.opencontainers.image.revision=<full-sha>`. The previous image is kept as
`robinhood-rs:live-rollback-<image-id12>`.

## Managed root: single source

The daemon's mount root is `RBH_LUSTRE_MANAGED_ROOT`, defined **only** in the
release's `packaging/docker/compose.yml`. Do not set it in `host.yml` or any
other override: a stale override is what once kept the deployment on
`/mnt/rbh-lustre` after the repo default moved to `/mnt`.

`cutover.sh` refuses to run if `host.yml` mentions the variable. It reads the
old root from the running daemon's environment and the new root from the
release compose file, and rewrites stored paths when they differ. To change
the root, change the repo compose file and release it.

## Release flow

Run from a checkout of the revision to release. Requires rootful Docker,
cargo/rustc, node (for the console build inside Docker), `jq`, `python3`,
`curl`, `flock`, and the Lustre client libraries on the host for the Rust
build.

For an existing database, apply the
[migration history index](../../README.md#database-and-policy-configuration)
before cutover. The script checks the index before stopping the daemon and
verifies the migration alerts endpoint after the new gateway starts.

```bash
# 1. Build and preflight. Does not touch running containers.
packaging/live/build-release.sh --repository "$PWD" [revision]
#    revision defaults to origin/main. Stages releases/<full-sha>, builds
#    robinhood-rs:console-main-<sha12> and robinhood-rs:live-main-<sha12>,
#    runs verify-image.sh (packaged UI, tokenless writes, request controls, SSE).
#    The Rust build uses -p robinhood-rs -p rbh-cli: rbh is the binary name,
#    rbh-cli is the package that builds it.

# 2. Cut over. Aborts unless the deployment is idle, the cluster is
#    daemon-managed with automatic restore, and the mount is present.
cd <deployment>/releases/<full-sha>
./cutover.sh robinhood-rs:live-main-<sha12> [--deployment DIR] [--filesystem ID]
```

`cutover.sh` checkpoints configs and dumps the catalog, tags the rollback
image, stops the daemon, rewrites stored mount paths if the root changed,
and recreates daemon and console-gateway on the new image. The daemon
restores the Lustre mount itself at startup; the script waits for it and
verifies health, the mount, gateway behaviour, API mount state and database
rows. Any failed verification rolls back containers, paths and configs
automatically. MariaDB is never recreated.

This procedure applies to a deployment initialized with this release's fresh
database schema. Reusing catalogs from previous versions is outside the supported
installation scope.

Stored paths live in `console_lustre_resources.metadata.path`,
`filesystems.mount_path`, and `filesystem_resource_snapshots.observation`;
the rewrite covers all three.

## Rollback

The checkpoint directory holds the previous `.env`, `host.yml`,
`deploy-compose`, optional `compose.yml`, the previous release's
`packaging/docker` files, and `catalog.sql.gz`. A failed cutover rolls back
automatically. To roll back manually after a successful cutover:

```bash
cd <deployment>
cp -p checkpoint-<sha7>.<rand>/{.env,host.yml,deploy-compose} .
./deploy-compose up -d --force-recreate --no-deps rbh-daemon console-gateway
# the daemon restores the mount at the old path itself on startup
```

If the cutover changed the managed root, the stored paths were rewritten to
the new root. Restore them by loading the checkpoint's catalog dump into
MariaDB (it predates the rewrite), or by reversing the path prefix in
`console_lustre_resources.metadata.path`, `filesystems.mount_path` and
`filesystem_resource_snapshots.observation`.

Checkpoints taken before the single-source rule may contain a
`RBH_LUSTRE_MANAGED_ROOT` override in their `host.yml`. After restoring such
a checkpoint, delete that line before the next cutover — `cutover.sh`
refuses to run while `host.yml` sets the variable.

## Clusters must be daemon-managed

The console's add-cluster form registers every cluster as daemon-managed
(应用管理挂载) with automatic restore enabled by default; the daemon mounts
it, unmounts it, and restores it at startup. `cutover.sh` requires this:
it aborts if the filesystem's registration is not
`owner=daemon, autoMount=true, desiredMounted=true`.

A legacy `external` registration (发现的外部挂载) predates this design and
is not restored by the daemon. Convert it before the next cutover by
editing the stored registration while the daemon is stopped — the console
cannot do this (it has no remove action, and the add form's option
allowlist excludes options such as `nouser_xattr` that legacy mounts use):

1. Stop the daemon container (the mount dies with its namespace).
2. Back up the catalog, then update
   `console_lustre_resources.metadata` for the filesystem: set `owner` to
   `"daemon"`, `autoMount` and `desiredMounted` to `true`, and `options` to
   the mount options the old manual mount used (for the live deployment:
   `["flock", "nouser_xattr"]`). Keep `id`, `name`, `path`, and `source`.
3. Start the daemon and confirm it restored the mount itself:
   `findmnt -t lustre` inside the container and
   `GET /api/filesystems/management` showing `owner=daemon, mounted=true`.
