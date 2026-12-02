# AGENTS.md

robinhood-rs: Rust rewrite of the [Robinhood Policy Engine](https://github.com/cea-hpc/robinhood)
for Lustre (plus a JuiceFS change-source adapter). Catalog from scans and
changelogs; policies via REST + web console, persisted in MariaDB as
`hsm.storage.io/v1alpha3` documents. The [README](README.md) is the reference
for deployment, commands, endpoints, configuration, signals, and metrics —
read it there, not here.

## Gate — run before every commit

```bash
cargo check --workspace --all-targets
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --lib
```

CI runs this gate plus `tests/e2e-compose.sh` and `tests/e2e-console.sh` on
PRs. Enable the format hook once per clone: `git config core.hooksPath .githooks`.
Console changes also need `npm --prefix web run typecheck` and
`npm --prefix web run build`.
Integration tests and e2e prerequisites: [tests/README.md](tests/README.md).
Then run `/code-review` on the diff; no CRITICAL or HIGH findings before commit.

## Correctness rules

1. Never `Handle::block_on()` inside `spawn_blocking` — it panics on
   `current_thread` runtimes. Use `Handle::spawn` or a channel back to async.
2. Match typed error variants (e.g. `LustreApiError::Ffi { errno, .. }`),
   never error-message substrings.
3. Shutdown/cleanup paths must not silently discard data: log dropped counts
   or propagate. Changelog events are filesystem truth.
4. Flush the batcher before reopening a changelog stream after an error,
   or replay duplicates structural events.
5. IGNORE_CANCEL dedup: verify no Rename/Hardlink between the Create+Unlink
   pair, check `last_link`, remove exactly one partner.

## Constraints that bite

- **Sync FFI.** All `lustre-api` methods block; async callers use
  `spawn_blocking`. Changelog user registration (`lctl`) works only on the
  MDS host. Lustre 2.12+ assumed, no runtime feature detection.
- **One database.** Everything durable (catalog, policies, runs, cursors,
  snapshots, console registrations) lives in `rbh_entries`; schema version
  checked at startup. scheduler-rs (pinned git dep) uses `MemoryStore` for
  wakeups only — there is no `rbh_scheduler` DB. No cross-DB foreign keys.
- **Writes are authorized.** `PolicyWriters` gates policy/run/filesystem
  writes: default deny; bearer mode via `RBH_POLICY_WRITERS_FILE` (SHA-256
  digests); trusted-gateway mode requires loopback + Unix socket +
  same-origin. Reads are open. Details: README "Configuration".
- **Triggers.** Policies: v1alpha3 `manual` / `periodic` / `pool_usage`.
  Classifiers: separate `schedule` string (`TriggerSpec`), evaluated on
  changelog ingest — not on a scheduler tick.
- **Execution path.** Production policy execution is native in `rbh-policy`
  (`policy/execution.rs`, `store/policy_execution/`). `rbh-actions` /
  `rbh-backup` are a dev-dependency path for integration tests, not the
  live executor.
- **Errors.** `thiserror` enums in library crates; `anyhow` only in binary
  entry points and daemon orchestration.
- **Tracing.** `#[tracing::instrument]` with correlation fields on public
  async fns; libraries depend on `tracing` only, subscriber setup lives in
  `rbh-observability`.

## Navigation

- Console interaction changes must follow [产品化 UE 规则](产品化UE的规则.md).
- Root `Cargo.toml`: hybrid workspace + package, 15 crates under `crates/`.
  `cargo run` → daemon; `robinhood heat-agent` → read-heat endpoint;
  CLI is `rbh` (`-p rbh-cli`). Crate roles: each crate's `lib.rs` doc header.
- `web/`: UmiJS Max + Ant Design + React 18 console; Playwright tests in
  `web/tests/` (`@daemon` tag needs a real backend).
- `agents/juicefs-changelog-agent/`: Go gRPC agent feeding `rbh-change-source`.
- [GLOSSARY.md](GLOSSARY.md) — domain terms (Chinese); use them in specs,
  tickets, tests, UI text. [docs/adr/](docs/adr/) — decision records; cite
  the ADR when revisiting a decision. When to write either:
  [docs/agents/domain.md](docs/agents/domain.md).
- [Issue tracker](docs/agents/issue-tracker.md) · [Triage labels](docs/agents/triage-labels.md)
- [Live deployment](packaging/live/README.md) — build, cutover, rollback of
  the live Compose deployment.
- Semantic reference for changelog/dedup behavior: the C original
  [cea-hpc/robinhood](https://github.com/cea-hpc/robinhood) (`chglog_reader.c`).
