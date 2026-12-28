#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TARGETS=(
  "scripts/install.sh"
  "scripts/pack-release.sh"
  "scripts/lint-shell.sh"
  "hatod/scripts/pack-binary-release.sh"
)

for script in "${TARGETS[@]}"; do
  bash -n "$script"
done

SHELLCHECK_BIN=""
if command -v shellcheck >/dev/null 2>&1; then
  SHELLCHECK_BIN="$(command -v shellcheck)"
elif [[ -x "${HOME}/.pi-lens/bin/shellcheck" ]]; then
  SHELLCHECK_BIN="${HOME}/.pi-lens/bin/shellcheck"
fi

if [[ -z "$SHELLCHECK_BIN" ]]; then
  if [[ "${CI:-}" == "true" || "${CI:-}" == "1" ]]; then
    echo "[lint-shell] ERROR: shellcheck is required in CI but was not found on PATH." >&2
    exit 1
  fi
  echo "[lint-shell] WARN: shellcheck not found; ran bash -n syntax checks only." >&2
  exit 0
fi

"$SHELLCHECK_BIN" "${TARGETS[@]}"
echo "[lint-shell] OK (${#TARGETS[@]} scripts passed bash -n and shellcheck)"
