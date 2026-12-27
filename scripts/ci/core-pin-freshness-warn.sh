#!/usr/bin/env bash
# XPIN-02 freshness guard — WARNING-ONLY (owner decision 2026-12-26: not fail-closed without a separate decision).
# Reports whether the repo's WASLA_CORE_SHA pin lags CORE's default branch, and whether CORE's
# contract surface changed after the pin. Always exits 0; emits ::warning:: annotations + a status line.
# Status values (last line, for tests/parsers): XPIN02_STATUS=FRESH|STALE_INTERNAL|STALE_SURFACE|NOT_ON_MAIN|MISSING_PIN|MISSING_CORE
# Env: CI_FILE (default .github/workflows/ci.yml), CORE_DIR (full-history CORE checkout), CORE_DEFAULT_REF (default origin/main),
#      PIN_JSON (optional, e.g. contracts/core-pin.json — must agree with ci.yml).
set -uo pipefail
ci="${CI_FILE:-.github/workflows/ci.yml}"
status() { echo "XPIN02_STATUS=$1"; exit 0; }
warn() { echo "::warning title=XPIN-02 core pin::$*"; }
pin="$(sed -n 's/^ *WASLA_CORE_SHA: *\([0-9a-f]\{40\}\) *$/\1/p' "$ci" 2>/dev/null | sort -u)"
if [ -z "$pin" ]; then warn "WASLA_CORE_SHA not found in $ci"; status MISSING_PIN; fi
if [ "$(wc -l <<<"$pin")" -gt 1 ]; then warn "multiple distinct WASLA_CORE_SHA values in $ci: $(echo $pin)"; status MISSING_PIN; fi
if [ -n "${PIN_JSON:-}" ]; then
  j="$(sed -n 's/.*"core_sha": *"\([0-9a-f]\{40\}\)".*/\1/p' "$PIN_JSON" 2>/dev/null)"
  if [ -z "$j" ]; then warn "core_sha missing in $PIN_JSON"; status MISSING_PIN; fi
  [ "$j" = "$pin" ] || { warn "$PIN_JSON core_sha ${j:0:8} != ci.yml ${pin:0:8}"; status MISSING_PIN; }
fi
if [ -z "${CORE_DIR:-}" ] || ! git -C "$CORE_DIR" rev-parse --git-dir >/dev/null 2>&1; then warn "CORE checkout unavailable (CORE_DIR=${CORE_DIR:-unset}); freshness unknown"; status MISSING_CORE; fi
ref="${CORE_DEFAULT_REF:-origin/main}"
head="$(git -C "$CORE_DIR" rev-parse --verify --quiet "$ref^{commit}")" || { warn "CORE ref $ref not found; freshness unknown"; status MISSING_CORE; }
git -C "$CORE_DIR" cat-file -e "$pin^{commit}" 2>/dev/null || { warn "pin ${pin:0:8} not present in CORE history (shallow clone or foreign SHA)"; status NOT_ON_MAIN; }
git -C "$CORE_DIR" merge-base --is-ancestor "$pin" "$head" || { warn "pin ${pin:0:8} is not an ancestor of CORE $ref ${head:0:8}"; status NOT_ON_MAIN; }
behind="$(git -C "$CORE_DIR" rev-list --count "$pin..$head")"
echo "xpin02: pin ${pin:0:8} · CORE $ref ${head:0:8} · behind=$behind"
[ "$behind" -eq 0 ] && status FRESH
surface=(contracts db src/modules/*/http.ts src/platform/http src/platform/eventing src/app.ts)
changed="$(cd "$CORE_DIR" && git diff --name-only "$pin" "$head" -- "${surface[@]}" 2>/dev/null)"
if [ -n "$changed" ]; then
  warn "CORE contract surface changed after pin ${pin:0:8} ($behind commits): $(echo $changed | tr ' ' ',')"
  status STALE_SURFACE
fi
warn "pin ${pin:0:8} is $behind commit(s) behind CORE ${head:0:8}; no contract-surface change"
status STALE_INTERNAL
