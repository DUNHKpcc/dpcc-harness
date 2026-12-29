#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PATH:$HOME/.local/bin"
missing=0
for tool in git node pnpm semgrep; do
  if command -v "$tool" >/dev/null; then
    echo "[ok] $tool: $(command -v "$tool")"
  else
    echo "[missing] $tool" >&2
    missing=1
  fi
done
if (( missing )); then exit 1; fi
if [[ ! -x "$(git rev-parse --git-path hooks)/pre-push" ]]; then
  echo "No executable pre-push hook found. Run pnpm hooks:install or chain .githooks/pre-push." >&2
fi
node -e '
  for (const pkg of ["typescript", "vite", "vitest", "electron"]) require.resolve(pkg);
  console.log("[ok] Project dependencies");
'
PI_RUNTIME_DOCTOR_CATALOG="$PWD/scripts/fixtures/pi-doctor-catalog.json" \
  PI_RUNTIME_DOCTOR_CREDENTIAL_PRESENT=true pnpm pi:runtime:check
