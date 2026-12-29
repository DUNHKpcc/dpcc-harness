#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PATH:$HOME/.local/bin"

mode="${1:---full}"
case "$mode" in
  --focused|--full) ;;
  --ci|--ci-focused)
    if [[ "${GITHUB_ACTIONS:-}" != true || "$(uname -s)" != Linux ]]; then
      echo "CI checks are restricted to GitHub Actions on Linux" >&2
      exit 2
    fi ;;
  *) echo "Unknown verification mode: $mode" >&2; exit 2 ;;
esac
if (( $# > 1 )); then echo "Expected a single verification mode" >&2; exit 2; fi

# Keep a concise record in the terminal or Actions log, without storing session state.
count=0
check() {
  local name="$1" start=$SECONDS
  shift
  echo "== $name =="
  "$@" || { local code=$?; echo "[failed] $name (exit $code)" >&2; exit "$code"; }
  echo "[ok] $name ($((SECONDS - start))s)"
  count=$((count + 1))
}

run_semgrep() (
  local state="$PWD/logs/semgrep"
  mkdir -p "$state/config" "$state/cache"
  if [[ -f /etc/ssl/cert.pem ]]; then
    export SSL_CERT_FILE="${SSL_CERT_FILE:-/etc/ssl/cert.pem}"
    export REQUESTS_CA_BUNDLE="${REQUESTS_CA_BUNDLE:-/etc/ssl/cert.pem}"
  fi
  export XDG_CONFIG_HOME="$state/config" XDG_CACHE_HOME="$state/cache"
  export SEMGREP_LOG_FILE="$state/semgrep.log" SEMGREP_SETTINGS_FILE="$state/settings.yml"
  export SEMGREP_SEND_METRICS=off SEMGREP_ENABLE_VERSION_CHECK=0
  semgrep scan --metrics=off --error --config .semgrep.yml .
)

echo "Verify $mode at $(git rev-parse --short HEAD) ($(git status --porcelain | wc -l | tr -d ' ') changed paths)"
# CI checks the complete push/PR range and docs in a separate job.
if [[ "$mode" != --ci* ]]; then
  check diff-check pnpm diff:check
  check lessons pnpm lessons:check
fi
case "$mode" in
  --focused) check affected pnpm test:affected ;;
  --ci-focused) check affected node scripts/verify/affected.mjs ci-unit ;;
  *) check unit-tests pnpm test ;;
esac
check typecheck pnpm typecheck
check semgrep run_semgrep

if [[ "$mode" == --full || "$mode" == --ci ]]; then
  check build pnpm build
  if [[ "$mode" == --full ]]; then
    check docs-check pnpm docs:check
    check test-map pnpm test-map:check
  fi
  check pi-integration pnpm test:pi-integration
  check electron-recovery pnpm test:electron-recovery
  check pi-runtime env PI_RUNTIME_DOCTOR_CATALOG="$PWD/scripts/fixtures/pi-doctor-catalog.json" \
    PI_RUNTIME_DOCTOR_CREDENTIAL_PRESENT=true pnpm pi:runtime:check
fi
if [[ "$mode" == --ci ]]; then
  check package-linux pnpm exec electron-builder --config electron-builder.config.js --config.npmRebuild=false --linux --dir --publish never
  version="$(node -p "require('./package.json').version")"
  check package-smoke pnpm package:smoke -- "release/$version"
fi
echo "Passed $count checks ($mode)"
