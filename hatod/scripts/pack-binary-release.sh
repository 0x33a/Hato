#!/usr/bin/env bash
set -euo pipefail

# Build a self-contained platform binary release tarball for Hato + SHA256SUMS + manifest.json.
# Output layout inside hato-<tag>-<os>-<arch>.tar.gz:
#   hato-<tag>-<os>-<arch>/
#     manifest.json
#     bin/hato                       (bun build --compile --external playwright-core)
#     bin/hato-context-server        (optional compiled MCP context server, if present)
#     web/dist/                      (built Web Console SPA)
#     prompts/                       (bundled prompt templates)
#     node_modules/playwright-core/  (externalized Playwright driver package)
#     package.json
#     config/mcp.example.toml
#     scripts/

REPO_DIR=""
OUT_DIR=""
VERSION_ARG=""
CHANNEL="stable"
DB_SCHEMA_VERSION="1"
SKIP_CHECKS=0
SKIP_WEB_BUILD=0
WITH_CONTEXT_SERVER=0
BUN_TARGET=""

usage() {
  cat <<'EOF'
Usage:
  bash scripts/pack-binary-release.sh --repo <hato-repo-dir> [options]

Options:
  --repo <dir>              Path to Hato repository (default: current directory)
  --out <dir>               Output directory for tarball + SHA256SUMS (default: <repo>/release)
  --version <ver|tag>       Release version or tag (default: package.json version)
  --channel <stable|nightly> Release channel metadata (default: stable)
  --db-schema-version <int> Database schema version written to manifest.json (default: 1)
  --target <bun-target>     Optional Bun compile target (e.g. bun-linux-x64, bun-linux-arm64)
  --skip-checks             Skip typecheck and bun test
  --skip-web-build          Reuse existing web/dist without running build:web
  --with-context-server     Also compile standalone bin/hato-context-server (~105 MB extra; prefer an internal subcommand in bin/hato)
  -h, --help                Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO_DIR="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --version) VERSION_ARG="$2"; shift 2 ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --db-schema-version) DB_SCHEMA_VERSION="$2"; shift 2 ;;
    --target) BUN_TARGET="$2"; shift 2 ;;
    --skip-checks) SKIP_CHECKS=1; shift ;;
    --skip-web-build) SKIP_WEB_BUILD=1; shift ;;
    --with-context-server) WITH_CONTEXT_SERVER=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$REPO_DIR" ]]; then
  REPO_DIR="$(pwd)"
fi
REPO_DIR="$(cd "$REPO_DIR" && pwd)"
if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="${REPO_DIR}/release"
fi
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

if ! [[ "$DB_SCHEMA_VERSION" =~ ^[0-9]+$ ]]; then
  echo "[pack-binary] ERROR: --db-schema-version must be a non-negative integer, got '${DB_SCHEMA_VERSION}'" >&2
  exit 1
fi

if [[ ! -f "${REPO_DIR}/package.json" || ! -f "${REPO_DIR}/src/cli/hato.ts" ]]; then
  echo "[pack-binary] ERROR: ${REPO_DIR} does not look like a Hato repository" >&2
  exit 1
fi

PKG_VERSION="$(bun -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "${REPO_DIR}/package.json")"
RAW_VER="${VERSION_ARG:-$PKG_VERSION}"
if [[ "$RAW_VER" == "nightly" ]]; then
  TAG="nightly"
  CLEAN_VER="$PKG_VERSION"
  CHANNEL="nightly"
elif [[ "$RAW_VER" =~ ^v ]]; then
  TAG="$RAW_VER"
  CLEAN_VER="${RAW_VER#v}"
else
  TAG="v${RAW_VER}"
  CLEAN_VER="$RAW_VER"
fi

OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH_NAME="x64" ;;
  aarch64|arm64) ARCH_NAME="arm64" ;;
  *) ARCH_NAME="$RAW_ARCH" ;;
esac
if [[ -n "$BUN_TARGET" ]]; then
  # Derive platform label from bun-<os>-<arch>
  PLATFORM="${BUN_TARGET#bun-}"
else
  PLATFORM="${OS_NAME}-${ARCH_NAME}"
fi

COMMIT_SHA="$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo "unknown")"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BUNDLE_NAME="hato-${TAG}-${PLATFORM}"
ARCHIVE_NAME="${BUNDLE_NAME}.tar.gz"
STAGE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

echo "[pack-binary] repo=${REPO_DIR} tag=${TAG} version=${CLEAN_VER} platform=${PLATFORM} commit=${COMMIT_SHA}"

if [[ "$SKIP_CHECKS" != "1" ]]; then
  echo "[pack-binary] 1/5 typecheck & tests..."
  (cd "$REPO_DIR" && bun --bun run typecheck && bun --bun run typecheck:tests && bun test --timeout 20000 tests/)
else
  echo "[pack-binary] 1/5 skipping typecheck & tests (--skip-checks)"
fi

if [[ "$SKIP_WEB_BUILD" != "1" ]]; then
  echo "[pack-binary] 2/5 building Web Console..."
  (cd "$REPO_DIR" && bun --bun run build:web)
else
  echo "[pack-binary] 2/5 reusing existing web/dist (--skip-web-build)"
fi

if [[ ! -s "${REPO_DIR}/web/dist/index.html" ]]; then
  echo "[pack-binary] ERROR: missing ${REPO_DIR}/web/dist/index.html" >&2
  exit 1
fi

PKG_DIR="${STAGE_DIR}/${BUNDLE_NAME}"
mkdir -p "${PKG_DIR}/bin" "${PKG_DIR}/web" "${PKG_DIR}/config" "${PKG_DIR}/scripts" "${PKG_DIR}/node_modules"

echo "[pack-binary] 3/5 compiling Hato binary (external: playwright-core)..."
COMPILE_ARGS=(
  build
  --compile
  --minify
  --external playwright-core
)
if [[ -n "$BUN_TARGET" ]]; then
  COMPILE_ARGS+=(--target "$BUN_TARGET")
fi

(cd "$REPO_DIR" && bun "${COMPILE_ARGS[@]}" src/cli/hato.ts --outfile "${PKG_DIR}/bin/hato")
chmod 0755 "${PKG_DIR}/bin/hato"

if [[ "$WITH_CONTEXT_SERVER" == "1" && -f "${REPO_DIR}/src/dispatch/context-server.ts" ]]; then
  echo "[pack-binary] 3b/5 compiling companion context-server binary..."
  (cd "$REPO_DIR" && bun "${COMPILE_ARGS[@]}" src/dispatch/context-server.ts --outfile "${PKG_DIR}/bin/hato-context-server")
  chmod 0755 "${PKG_DIR}/bin/hato-context-server"
fi

echo "[pack-binary] 4/5 assembling runtime assets & manifest.json..."
cp -R "${REPO_DIR}/web/dist" "${PKG_DIR}/web/dist"
cp -R "${REPO_DIR}/prompts" "${PKG_DIR}/prompts"
cp "${REPO_DIR}/package.json" "${PKG_DIR}/package.json"
if [[ -f "${REPO_DIR}/config/mcp.example.toml" ]]; then
  cp "${REPO_DIR}/config/mcp.example.toml" "${PKG_DIR}/config/mcp.example.toml"
fi
if [[ -f "${REPO_DIR}/.env.example" ]]; then
  cp "${REPO_DIR}/.env.example" "${PKG_DIR}/.env.example"
fi
if [[ -f "${REPO_DIR}/README.md" ]]; then
  cp "${REPO_DIR}/README.md" "${PKG_DIR}/README.md"
fi
if [[ -d "${REPO_DIR}/node_modules/playwright-core" ]]; then
  cp -R "${REPO_DIR}/node_modules/playwright-core" "${PKG_DIR}/node_modules/playwright-core"
else
  echo "[pack-binary] WARNING: ${REPO_DIR}/node_modules/playwright-core not found; browser features will require playwright-core at runtime" >&2
fi

bun -e '
  const fs = require("node:fs");
  const [outPath, version, tag, channel, commit, dbSchemaVer, platform, builtAt] = process.argv.slice(1);
  const manifest = {
    manifest_version: 1,
    version,
    tag,
    channel,
    commit,
    db_schema_version: Number(dbSchemaVer),
    entrypoint: "bin/hato",
    args: ["start"],
    version_args: ["--version"],
    platform,
    built_at: builtAt,
    runtime_mode: "binary",
  };
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n");
' "${PKG_DIR}/manifest.json" "${CLEAN_VER}" "${TAG}" "${CHANNEL}" "${COMMIT_SHA}" "${DB_SCHEMA_VERSION}" "${PLATFORM}" "${BUILT_AT}"

echo "[pack-binary] 5/5 packing ${OUT_DIR}/${ARCHIVE_NAME} and SHA256SUMS..."
COPYFILE_DISABLE=1 tar -czf "${OUT_DIR}/${ARCHIVE_NAME}" -C "$STAGE_DIR" "$BUNDLE_NAME"

SUM_LINE=""
if command -v sha256sum >/dev/null 2>&1; then
  SUM_LINE="$(cd "$OUT_DIR" && sha256sum "${ARCHIVE_NAME}")"
elif command -v shasum >/dev/null 2>&1; then
  SUM_LINE="$(cd "$OUT_DIR" && shasum -a 256 "${ARCHIVE_NAME}")"
fi
if [[ -n "$SUM_LINE" ]]; then
  SUMS_FILE="${OUT_DIR}/SHA256SUMS"
  SUMS_TMP="${STAGE_DIR}/SHA256SUMS.tmp"
  if [[ -f "$SUMS_FILE" ]]; then
    awk -v target="$ARCHIVE_NAME" '{ f = $2; sub(/^\*/, "", f); if (f != target) print }' "$SUMS_FILE" > "$SUMS_TMP"
  else
    : > "$SUMS_TMP"
  fi
  printf '%s\n' "$SUM_LINE" >> "$SUMS_TMP"
  LC_ALL=C sort -k2,2 "$SUMS_TMP" -o "$SUMS_TMP"
  mv "$SUMS_TMP" "$SUMS_FILE"
fi

echo "[pack-binary] done:"
ls -lh "${OUT_DIR}/${ARCHIVE_NAME}" "${OUT_DIR}/SHA256SUMS"
cat "${OUT_DIR}/SHA256SUMS"
