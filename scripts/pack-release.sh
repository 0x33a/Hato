#!/usr/bin/env bash
set -euo pipefail

# Hato 发行版打包脚本（Bun 运行时）：类型检查 -> 测试 -> 构建 Web Console -> 打包最小归档并生成 SHA256SUMS

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="${1:-$(bun -e "console.log(require('./package.json').version)")}"
if [[ "$VERSION" =~ ^[0-9] ]]; then
  TAG="v${VERSION}"
else
  TAG="$VERSION"
fi
ARCHIVE_NAME="hato-${TAG}.tar.gz"
RELEASE_DIR="${ROOT_DIR}/release"
STAGE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

echo "[release] 目标版本: ${TAG}"

if [[ "${HATO_PACK_SKIP_CHECKS:-0}" == "1" ]]; then
  echo "[release] 1/4~3/4 跳过检查与构建（HATO_PACK_SKIP_CHECKS=1）..."
else
  echo "[release] 1/4 类型检查..."
  bun --bun run typecheck
  bun --bun run typecheck:protocol
  bun --bun run typecheck:tests

  echo "[release] 2/4 运行自动化测试..."
  bun test --timeout 20000 tests/ web/tests/

  echo "[release] 3/4 构建 Web Console 与 Hato App..."
  bun --bun run build:web
  bun --bun run build:app
fi

echo "[release] 4/4 组装发行版文件并生成校验..."
if [[ ! -s "${ROOT_DIR}/web/dist/index.html" ]]; then
  echo "[release] 错误: 缺少 web/dist/index.html 构建产物，请先运行 bun run build:web 或取消 HATO_PACK_SKIP_CHECKS=1" >&2
  exit 1
fi
if [[ ! -s "${ROOT_DIR}/app/dist/index.html" ]]; then
  echo "[release] 错误: 缺少 app/dist/index.html 构建产物，请先运行 bun run build:app 或取消 HATO_PACK_SKIP_CHECKS=1" >&2
  exit 1
fi
PKG_DIR="${STAGE_DIR}/hato-${TAG}"
mkdir -p "${PKG_DIR}/config" "${PKG_DIR}/scripts" "${PKG_DIR}/web" "${PKG_DIR}/app" "${PKG_DIR}/packages"

cp -R "${ROOT_DIR}/src" "${PKG_DIR}/src"
cp -R "${ROOT_DIR}/web/dist" "${PKG_DIR}/web/dist"
cp -R "${ROOT_DIR}/app/dist" "${PKG_DIR}/app/dist"
cp -R "${ROOT_DIR}/packages/protocol" "${PKG_DIR}/packages/protocol"
rm -rf "${PKG_DIR}/packages/protocol/node_modules"
cp -R "${ROOT_DIR}/prompts" "${PKG_DIR}/prompts"

cp "${ROOT_DIR}/package.json" "${PKG_DIR}/package.json"
if [[ -f "${ROOT_DIR}/bun.lock" ]]; then
  cp "${ROOT_DIR}/bun.lock" "${PKG_DIR}/bun.lock"
fi
cp "${ROOT_DIR}/tsconfig.json" "${PKG_DIR}/tsconfig.json"
cp "${ROOT_DIR}/README.md" "${PKG_DIR}/README.md"
cp "${ROOT_DIR}/.env.example" "${PKG_DIR}/.env.example"
cp "${ROOT_DIR}/config/mcp.example.toml" "${PKG_DIR}/config/mcp.example.toml"
cp "${ROOT_DIR}/scripts/install.sh" "${PKG_DIR}/scripts/install.sh"
chmod +x "${PKG_DIR}/scripts/install.sh"
if [[ -f "${ROOT_DIR}/scripts/hato.service.example" ]]; then
  cp "${ROOT_DIR}/scripts/hato.service.example" "${PKG_DIR}/scripts/hato.service.example"
fi
if [[ -f "${ROOT_DIR}/scripts/migrate-bubble-delimiter.ts" ]]; then
  cp "${ROOT_DIR}/scripts/migrate-bubble-delimiter.ts" "${PKG_DIR}/scripts/migrate-bubble-delimiter.ts"
  chmod +x "${PKG_DIR}/scripts/migrate-bubble-delimiter.ts"
fi
if [[ -f "${ROOT_DIR}/scripts/backfill-memory-endpoints.ts" ]]; then
  cp "${ROOT_DIR}/scripts/backfill-memory-endpoints.ts" "${PKG_DIR}/scripts/backfill-memory-endpoints.ts"
  chmod +x "${PKG_DIR}/scripts/backfill-memory-endpoints.ts"
fi
if [[ -f "${ROOT_DIR}/scripts/migrate-app-v1.ts" ]]; then
  cp "${ROOT_DIR}/scripts/migrate-app-v1.ts" "${PKG_DIR}/scripts/migrate-app-v1.ts"
  chmod +x "${PKG_DIR}/scripts/migrate-app-v1.ts"
fi
cp "${ROOT_DIR}/scripts/memory-maintenance.ts" "${PKG_DIR}/scripts/memory-maintenance.ts"
chmod +x "${PKG_DIR}/scripts/memory-maintenance.ts" "${PKG_DIR}/src/cli/hato.ts"

for doc_file in "docs/architecture.md" "docs/app-architecture.md" "docs/app-deployment.md"; do
  if [[ -f "${ROOT_DIR}/${doc_file}" ]]; then
    mkdir -p "${PKG_DIR}/docs"
    cp "${ROOT_DIR}/${doc_file}" "${PKG_DIR}/${doc_file}"
  fi
done

mkdir -p "$RELEASE_DIR"
COPYFILE_DISABLE=1 tar -czf "${RELEASE_DIR}/${ARCHIVE_NAME}" -C "$STAGE_DIR" "hato-${TAG}"

if command -v shasum >/dev/null 2>&1; then
  SUM_LINE="$(cd "$RELEASE_DIR" && shasum -a 256 "${ARCHIVE_NAME}")"
elif command -v sha256sum >/dev/null 2>&1; then
  SUM_LINE="$(cd "$RELEASE_DIR" && sha256sum "${ARCHIVE_NAME}")"
else
  echo "[release] 错误: 缺少 shasum 或 sha256sum，无法生成 SHA256SUMS" >&2
  exit 1
fi

SUM_TMP="${RELEASE_DIR}/.SHA256SUMS.tmp.$$"
if [[ -f "${RELEASE_DIR}/SHA256SUMS" ]]; then
  awk -v file="$ARCHIVE_NAME" '$2 != file && $2 != ("*" file)' "${RELEASE_DIR}/SHA256SUMS" > "$SUM_TMP"
else
  : > "$SUM_TMP"
fi
printf '%s\n' "$SUM_LINE" >> "$SUM_TMP"
mv "$SUM_TMP" "${RELEASE_DIR}/SHA256SUMS"

echo "[release] 发行版生成完成:"
ls -lh "${RELEASE_DIR}/${ARCHIVE_NAME}" "${RELEASE_DIR}/SHA256SUMS"
