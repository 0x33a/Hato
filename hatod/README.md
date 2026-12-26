# `hatod` — Hato Safe Atomic Updater & Process Supervisor

`hatod` is a standalone, statically compiled Go supervisor and atomic safe-updater daemon for [Hato](https://github.com/0x33a/Hato).

It runs with **zero external runtime dependencies** (`CGO_ENABLED=0`, built-in pure-Go SQLite engine via `modernc.org/sqlite`), so even if a Hato release or Bun upgrade breaks, `hatod` stays online, rolls back atomically, and restores service cleanly.

---

## Key Capabilities

- **Immutable Release Directory Layout + Atomic Symlink Switching**
  - Releases live under `<root>/releases/<id>/` and are never modified in place.
  - `current` and `previous` symlinks are switched atomically via temporary symlink + `rename(2)` + directory `fsync`.
  - User data (`/var/lib/hato/` — `hato.toml`, `models.toml`, `mcp.toml`, `.env`, `hato.db`, `media/`, `notebook/`, `stickers/`) is strictly separated from release code; `hatod` runs as non-root `hato:hato` (see `deploy/hatod.service.example`), strips daemon tokens & `NOTIFY_SOCKET` before spawning Hato/preflight/`bun install`, and enforces absolute `[paths]` in `hato.toml` outside `<root>/releases/`.
- **Built-in Online SQLite Snapshot (`VACUUM INTO`) & Schema-Aware Rollback**
  - Before touching the running Hato process or symlinks, `hatod` takes a WAL-safe online snapshot via `VACUUM INTO` and verifies it with `PRAGMA quick_check`.
  - Records both `PRAGMA user_version` and a normalized SHA-256 fingerprint of `sqlite_master` DDL statements.
  - On automatic rollback: if the failed candidate did **not** alter DB schema and `PRAGMA quick_check` passes, the live database is left untouched; if schema changed or DB integrity failed, the pre-upgrade snapshot is safely restored while moving the rolled-back DB + `-wal`/`-shm` into a quarantine folder (zero data is ever silently deleted).
- **5-Step Safe Upgrade Transaction**
  1. **Prepare & Verify (zero downtime)**: download from GitHub Releases (`stable` / `nightly`, repo default `0x33a/Hato`), direct URL, or local `.tar.gz`; verify `SHA256SUMS`; extract with tar-slip & symlink-escape protection; validate `manifest.json`; run preflight `--version` smoke test.
  2. **Online DB Snapshot**: create & verify SQLite snapshot + schema fingerprint before stopping Hato.
  3. **Graceful Stop + Atomic Switch + Start**: send `SIGTERM` to Hato's process group (`stop_timeout=20s` > Hato's 15s internal shutdown timeout, escalating to `SIGKILL` on `-pgid` if stuck), atomically switch `previous`/`current`, launch new version with concrete `WorkingDirectory`.
  4. **Health Observation Window**: watch child liveness immediately + probe `GET /api/health` (`ok === true` + expected version match) + stability soak window (`stability_window=5s`).
  5. **Automatic Rollback**: on startup crash, health timeout, version mismatch, or soak crash, stop candidate, restore `current`/`previous` symlinks, conditionally restore DB snapshot, restart old version, verify recovery, and persist crash log tail + diagnostics in `state/state.json`.
- **Single Binary Daemon + Control API + CLI**
  - Control API over Unix domain socket (`<root>/state/hatod.sock`, mode `0600`) and optional loopback TCP (`127.0.0.1:3822`, Bearer token via `http_token_env`).
  - `systemd` `Type=notify` (`sd_notify`) support and exclusive `flock` preventing duplicate daemon instances.
  - Supports both **compiled binary bundles** (`manifest.json` + `bin/hato`) and **legacy Bun source releases** (`src/main.ts`) for phased migration.

---

## Disk Layout

```text
/opt/hato/                         # configurable via root_dir
├── hatod                          # static Go binary (daemon + CLI)
├── hatod.toml                     # optional config file
├── current  -> releases/v0.1.15   # atomic symlink
├── previous -> releases/v0.1.14   # previous known-good release
├── releases/                      # immutable release directories (retains N=3; never prunes current/previous)
│   ├── v0.1.14/
│   └── v0.1.15/
│       ├── manifest.json
│       ├── bin/hato               # bun build --compile --external playwright-core
│       ├── web/dist/
│       ├── prompts/
│       └── node_modules/playwright-core/
├── staging/                       # transient download / verify / unpack workspace
├── backups/                       # pre-upgrade SQLite online snapshots (.db + .meta.json)
└── state/
    ├── state.json                 # atomic JSON state & upgrade/rollback history
    ├── hatod.sock                 # Unix domain socket (0600)
    └── hatod.lock                 # exclusive flock
```

---

## Build & Test

```bash
# Build static zero-dependency binary -> bin/hatod
make build

# Run unit & end-to-end integration tests
make test
make test-race

# Cross-compile for ARM64 Linux
make build-linux-arm64
```

---

## CLI Reference

```bash
# Run daemon (typically managed by systemd)
hatod serve --config /opt/hato/hatod.toml

# Initialize immutable layout from an existing Hato directory or release archive
hatod bootstrap --root /opt/hato --source /path/to/hato
hatod bootstrap --root /opt/hato --archive dist/hato-v0.1.15-linux-x64.tar.gz

# Inspect daemon, child process, symlinks, health, releases, backups, and logs
hatod status
hatod releases
hatod backups
hatod logs --lines 100

# Check GitHub Releases (stable or nightly)
hatod check-update
hatod check-update --channel nightly

# Trigger safe atomic upgrade (from GitHub, direct URL, or local tarball)
hatod upgrade --channel stable
hatod upgrade --channel nightly
hatod upgrade --version v0.1.15
hatod upgrade --archive /path/to/hato-v0.1.15-linux-x64.tar.gz
hatod upgrade --archive /path/to/hato-v0.1.15-linux-x64.tar.gz --dry-run

# Manual rollback / graceful restart / on-demand SQLite snapshot / maintenance / pruning
hatod rollback                        # roll back to previous (restore-db=auto)
hatod rollback --target v0.1.14 --restore-db always
hatod restart
hatod backup
hatod maintenance on --reason "app-v1 migration"
hatod maintenance off
hatod upgrade --archive /path/to/hato-v0.2.0-linux-x64.tar.gz --backup-id <id> --health-url http://127.0.0.1:3821/api/health
hatod prune
```

---

## Control API (`/v1/...`)

Served over `<root>/state/hatod.sock` (and optionally `http_listen = "127.0.0.1:3822"` with `Authorization: Bearer $<http_token_env>`):

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1/status` | Daemon info, symlink targets, supervisor PID/uptime, live `/api/health`, persistent state |
| `GET` | `/v1/releases` | List installed releases (`is_current`, `is_previous`, `manifest`) |
| `GET` | `/v1/backups` | List SQLite snapshots + schema fingerprints |
| `GET` | `/v1/logs?lines=100` | Tail of captured Hato child stdout/stderr |
| `GET` | `/v1/check-update?channel=stable\|nightly` | Check GitHub Releases for newer version |
| `POST` | `/v1/upgrade` | Execute 5-step atomic upgrade with automatic rollback |
| `POST` | `/v1/rollback` | Execute manual rollback (`target_release`, `restore_db`: `auto\|always\|never`, `backup_id`) |
| `POST` | `/v1/restart` | Gracefully restart Hato and verify `/api/health` |
| `POST` | `/v1/backup` | Create an immediate online SQLite snapshot |
| `POST` | `/v1/maintenance` | Enable/disable persistent maintenance mode (`enabled`, `reason`) across daemon restarts |
| `POST` | `/v1/prune` | Prune old releases & backups (never deletes `current`/`previous`) |

---

## Self-Contained Binary Release Bundle (`manifest.json`)

Use [`scripts/pack-binary-release.sh`](scripts/pack-binary-release.sh) to build platform tarballs (`hato-<tag>-<os>-<arch>.tar.gz` + `SHA256SUMS`):

```bash
bash scripts/pack-binary-release.sh --repo /opt/hato --out /tmp/hato-dist --skip-checks --skip-web-build
```

### Upstream Hato Compatibility Notes for Pure-Binary Releases

Verified empirically by running `scripts/pack-binary-release.sh --repo /opt/hato` (read-only against Hato `v0.1.14`): `bun build --compile --minify --external playwright-core` succeeds cleanly (~108 MB ELF binary, ~52 MB compressed tarball), and surfaced three small adjustments needed in Hato's repository before cutting GitHub Releases over to pure binary bundles:

1. **`src/version.ts` (`DEFAULT_PACKAGE_ROOT`)**: `fileURLToPath(import.meta.url)` resolves inside Bun's virtual `/$bunfs` filesystem when compiled, causing `./bin/hato --version` to print `hato v0.0.0` (verified directly!). Fix by resolving `package.json` from `process.cwd()` / `dirname(dirname(process.execPath))` (or build-time `--define` version injection) when running in a compiled executable.
2. **`src/cli/hato.ts` (`PACKAGE_ROOT` & `process.chdir`)**: `process.chdir(PACKAGE_ROOT)` will fail with `ENOENT` if `PACKAGE_ROOT` points into `/$bunfs`. When running as `<release>/bin/hato`, resolve package root to `dirname(dirname(process.execPath))` (or keep `process.cwd()`, which `hatod` already sets to the concrete `<root>/releases/<id>` directory).
3. **`src/worker/external-cli.ts` (`buildContextMcpSpec`)**: currently spawns `../dispatch/context-server.ts` via `bun`. Prefer exposing an internal subcommand (`hato internal-context-server`) inside the single `bin/hato` binary rather than shipping a second compiled Bun binary (which adds ~105 MB uncompressed / ~52 MB compressed; opt-in via `--with-context-server` in `scripts/pack-binary-release.sh`).
4. **Repository slug cleanup**: update legacy `peach0x33a/hato` references in `src/utils/update-check.ts`, `src/cli/hato.ts`, and `scripts/install.sh` to `0x33a/Hato`.

Because `hatod` transparently supports both `runtime_mode: "binary"` and `runtime_mode: "bun-source"`, existing Bun source tarballs without bundled `node_modules/` are prepared automatically via `bun install --production --frozen-lockfile` during Step 1 staging (requires registry/network access on the host; omit `--frozen-lockfile` automatically if `bun.lock` is absent). Once the Hato patches above land and `release.yml` publishes platform binary bundles, upgrades become fully self-contained and offline-safe.
