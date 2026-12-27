#!/usr/bin/env bash
# Tests: old / new / missing-data cases. Builds a synthetic CORE repo; no network.
set -u; S="$(cd "$(dirname "$0")" && pwd)/core-pin-freshness-warn.sh"; T=$(mktemp -d); pass=0; fail=0
git init -q -b main "$T/core"; cd "$T/core"; git config user.email t@t; git config user.name t
mkdir -p contracts src/lib; echo a > contracts/x.yaml; echo a > src/lib/i.ts; git add -A; git commit -qm c1; C1=$(git rev-parse HEAD)
echo b > src/lib/i.ts; git commit -qam c2-internal; C2=$(git rev-parse HEAD)
echo b > contracts/x.yaml; git commit -qam c3-surface; C3=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/main "$C3"
git checkout -qb other "$C1"; echo z > z; git add z; git commit -qm foreign; F=$(git rev-parse HEAD); git checkout -q main
mk() { mkdir -p "$T/r/.github/workflows"; printf 'env:\n  WASLA_CORE_SHA: %s\n' "$1" > "$T/r/.github/workflows/ci.yml"; }
run() { local exp=$1; shift; out="$(cd "$T/r" && env "$@" bash "$S" 2>&1)"; rc=$?; got=$(tail -1 <<<"$out")
  if [ $rc -eq 0 ] && [ "$got" = "XPIN02_STATUS=$exp" ] && { [ "$exp" = FRESH ] || grep -q '::warning' <<<"$out"; }; then pass=$((pass+1)); echo "PASS $exp"; else fail=$((fail+1)); echo "FAIL want=$exp rc=$rc"; echo "$out"; fi; }
mk "$C3"; run FRESH CORE_DIR="$T/core"                                  # new pin
mk "$C2"; CORE_DEFAULT_REF=$C2 run FRESH CORE_DIR="$T/core" CORE_DEFAULT_REF=$C2
mk "$C1"; (cd "$T/core"; git update-ref refs/remotes/origin/main "$C2"); run STALE_INTERNAL CORE_DIR="$T/core"   # old, internal only
(cd "$T/core"; git update-ref refs/remotes/origin/main "$C3"); run STALE_SURFACE CORE_DIR="$T/core"              # old, surface changed
mk "$F"; run NOT_ON_MAIN CORE_DIR="$T/core"                                         # foreign SHA
mk "0123456789abcdef0123456789abcdef01234567"; run NOT_ON_MAIN CORE_DIR="$T/core"   # unknown SHA
rm -f "$T/r/.github/workflows/ci.yml"; run MISSING_PIN CORE_DIR="$T/core"          # missing ci.yml
mkdir -p "$T/r/.github/workflows"; echo 'env: {}' > "$T/r/.github/workflows/ci.yml"; run MISSING_PIN CORE_DIR="$T/core"  # pin absent
printf '  WASLA_CORE_SHA: %s\n  WASLA_CORE_SHA: %s\n' $C1 $C3 > "$T/r/.github/workflows/ci.yml"; run MISSING_PIN CORE_DIR="$T/core"  # conflicting pins
mk "$C3"; echo '{"core_sha": "'$C1'"}' > "$T/r/pin.json"; run MISSING_PIN CORE_DIR="$T/core" PIN_JSON=pin.json   # json mismatch
echo '{"core_sha": "'$C3'"}' > "$T/r/pin.json"; run FRESH CORE_DIR="$T/core" PIN_JSON=pin.json
echo '{}' > "$T/r/pin.json"; run MISSING_PIN CORE_DIR="$T/core" PIN_JSON=pin.json
run MISSING_CORE CORE_DIR=                                                          # CORE unset
run MISSING_CORE CORE_DIR="$T/nonexistent"
run MISSING_CORE CORE_DIR="$T/core" CORE_DEFAULT_REF=refs/heads/nope
echo "TOTAL pass=$pass fail=$fail"; rm -rf "$T"; [ $fail -eq 0 ]
