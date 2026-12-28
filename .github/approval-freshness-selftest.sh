#!/usr/bin/env bash
# Self-test for .github/workflows/approval-freshness.yml (DIR-2026-12-27-09 §3).
# Runs the workflow's own `run:` block against a mocked `gh` and checks the verdict of each case.
# Usage: bash .github/approval-freshness-selftest.sh [path/to/approval-freshness.yml]
# Needs bash, jq, python3 with PyYAML (present on ubuntu-24.04 runners).
set -uo pipefail
wf_file=${1:-.github/workflows/approval-freshness.yml}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
python3 - "$wf_file" >"$work/run.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1]))
print(doc["jobs"]["approval-freshness"]["steps"][0]["run"])
PY
[ -s "$work/run.sh" ] || { echo "selftest: cannot extract the run block from $wf_file"; exit 2; }

# Fixture: PR #1 by alice, head h1, code owners alice bob carol.
#   SUITES: created_at of the check suites on h1 (when h1 reached GitHub)
#   RUNS:   created_at of the pull_request runs of this workflow on h1 (when h1 reached a PR)
gh() {
  case "$*" in
    *"pulls/1/reviews"*) jq -c '.[]' <<<"$REVIEWS" ;;
    *"pulls/1"*) echo '{"head":{"sha":"h1"},"user":{"login":"alice"},"base":{"ref":"main"}}' ;;
    *"contents/.github/CODEOWNERS"*) printf '* @alice @bob @carol\n' | base64 -w0 ;;
    *"contents/"*) return 1 ;;
    *"check-suites"*) printf '%s\n' $SUITES ;;
    *"actions/runs/42"*) echo 7 ;;
    *"actions/workflows/7/runs"*"head_sha=h1"*) [ -n "$RUNS" ] && printf '%s\n' $RUNS ;;
    *) echo "unmocked: gh $*" >&2; return 1 ;;
  esac
}
export -f gh

pass=0; fail=0
case_() { # name expected_rc reviews suites runs
  local name=$1 want=$2
  REVIEWS=$3 SUITES=$4 RUNS=$5 REPO=o/r PR=1 RUN_ID=42 bash "$work/run.sh" >"$work/out" 2>&1; local rc=$?
  if [ "$rc" = "$want" ]; then pass=$((pass+1)); echo "ok   $name (rc=$rc)"
  else fail=$((fail+1)); echo "FAIL $name: rc=$rc want=$want :: $(tail -1 "$work/out")"; fi
}
A() { printf '{"user":{"login":"%s"},"state":"%s","submitted_at":"%s"}' "$1" "$2" "$3"; }
T10=2026-12-27T10:00:00Z; T1030=2026-12-27T10:30:00Z; T11=2026-12-27T11:00:00Z; T09=2026-12-27T09:00:00Z

case_ "fresh approval passes"                      0 "[$(A bob APPROVED $T1030)]" "$T10" "$T10"
case_ "stale approval fails"                       1 "[$(A bob APPROVED $T09)]"   "$T10" "$T10"
case_ "no approval passes with a notice"           0 "[]"                         "$T10" "$T10"
case_ "changes requested fails"                    1 "[$(A carol CHANGES_REQUESTED $T1030)]" "$T10" "$T10"
case_ "author's own approval does not count"       0 "[$(A alice APPROVED $T1030)]" "$T10" "$T10"
case_ "dismissed approval is not stale"            0 "[$(A bob DISMISSED $T1030)]" "$T10" "$T10"
# DIR-09 §3: h1 had a check suite at 10:00 (pushed to another branch) and reached this PR at 11:00.
case_ "suite predates the PR: approval between fails" 1 "[$(A bob APPROVED $T1030)]" "$T10" "$T11"
case_ "suite predates the PR: approval after passes"  0 "[$(A bob APPROVED 2026-12-27T11:05:00Z)]" "$T10" "$T11"
# Branch reset back to h1: a second pull_request run at 11:00 (a re-run keeps the first one's created_at).
case_ "reset back to an older head: old approval fails" 1 "[$(A bob APPROVED $T1030)]" "$T10" "$T10 $T11"
case_ "no pull_request run for the head: fail-closed"   1 "[$(A bob APPROVED $T1030)]" "$T10" ""

echo "selftest: $pass passed, $fail failed"
[ "$fail" = 0 ]
