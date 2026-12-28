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

# Fixture: PR #1 by alice, head h1, code owners alice bob carol; this run is run 42 of workflow 7.
#   SUITES: created_at of the check suites on h1 (when h1 reached GitHub)
#   RUNS:   pull_request runs of this workflow on h1, as "created_at@pr,pr" (pull_requests[] numbers; may be empty)
#   CUR:    this run, as "event head_sha created_at"
jqarg() { while [ $# -gt 0 ]; do [ "$1" = --jq ] && { printf '%s' "$2"; return; }; shift; done; }
gh() {
  case "$*" in
    *"pulls/1/reviews"*) jq -c '.[]' <<<"$REVIEWS" ;;
    *"pulls/1"*) echo '{"head":{"sha":"h1"},"user":{"login":"alice"},"base":{"ref":"main"}}' ;;
    *"contents/.github/CODEOWNERS"*) printf '* @alice @bob @carol\n' | base64 -w0 ;;
    *"contents/"*) return 1 ;;
    *"check-suites"*) printf '%s\n' $SUITES ;;
    *"actions/runs/42"*) read -r e h c <<<"$CUR"
      jq -nc --arg e "$e" --arg h "$h" --arg c "$c" '{workflow_id:7,event:$e,head_sha:$h,created_at:$c}' | jq -r "$(jqarg "$@")" ;;
    *"actions/workflows/7/runs"*"head_sha=h1"*)
      for r in $RUNS; do jq -nc --arg c "${r%%@*}" --arg p "${r#*@}" \
        '{created_at:$c,head_sha:"h1",event:"pull_request",pull_requests:[$p|split(",")[]|select(.!="")|{number:tonumber}]}'
      done | jq -sc '{workflow_runs:.}' | jq -r "$(jqarg "$@")" ;;
    *) echo "unmocked: gh $*" >&2; return 1 ;;
  esac
}
export -f gh jqarg

pass=0; fail=0
case_() { # name expected_rc reviews suites runs [cur]
  local name=$1 want=$2
  REVIEWS=$3 SUITES=$4 RUNS=$5 CUR=${6:-"pull_request h1 ${5%%@*}"} REPO=o/r PR=1 RUN_ID=42 bash "$work/run.sh" >"$work/out" 2>&1; local rc=$?
  if [ "$rc" = "$want" ]; then pass=$((pass+1)); echo "ok   $name (rc=$rc)"
  else fail=$((fail+1)); echo "FAIL $name: rc=$rc want=$want :: $(tail -1 "$work/out")"; fi
}
A() { printf '{"user":{"login":"%s"},"state":"%s","submitted_at":"%s"}' "$1" "$2" "$3"; }
T09=2026-12-27T09:00:00Z; T10=2026-12-27T10:00:00Z; T1030=2026-12-27T10:30:00Z; T11=2026-12-27T11:00:00Z; T1105=2026-12-27T11:05:00Z
OK="[$(A bob APPROVED $T1030)]"

case_ "fresh approval passes"                      0 "$OK"                          "$T10" "$T10@1"
case_ "stale approval fails"                       1 "[$(A bob APPROVED $T09)]"     "$T10" "$T10@1"
case_ "no approval passes with a notice"           0 "[]"                           "$T10" "$T10@1"
case_ "changes requested fails"                    1 "[$(A carol CHANGES_REQUESTED $T1030)]" "$T10" "$T10@1"
case_ "author's own approval does not count"       0 "[$(A alice APPROVED $T1030)]" "$T10" "$T10@1"
case_ "dismissed approval is not stale"            0 "[$(A bob DISMISSED $T1030)]"  "$T10" "$T10@1"
# DIR-09 §3: h1 had a check suite at 10:00 (pushed to another branch) and reached this PR at 11:00.
case_ "suite predates the PR: approval between fails" 1 "$OK"                       "$T10" "$T11@1"
case_ "suite predates the PR: approval after passes"  0 "[$(A bob APPROVED $T1105)]" "$T10" "$T11@1"
# Branch reset back to h1: a second pull_request run at 11:00; the retrigger may re-run the 10:00 one (this run).
case_ "reset back to an older head: old approval fails" 1 "$OK" "$T10" "$T10@1 $T11@1" "pull_request h1 $T10"
# PR isolation (review of trust#139): the same SHA h1 is also the head of PR #2.
case_ "another PR's later run on the SHA does not move this PR's arrival" 0 "$OK" "$T10" "$T10@1 $T11@2" "pull_request h1 $T10"
case_ "another PR's earlier run cannot stand in for this PR"             1 "$OK" "$T09" "$T09@2 $T11@1" "pull_request h1 $T11"
case_ "only another PR's run is listed: this run still decides"          1 "$OK" "$T09" "$T09@2"        "pull_request h1 $T11"
case_ "pull_requests[] empty (live set changed): this run still decides" 1 "$OK" "$T09" "$T11@"         "pull_request h1 $T11"
# Fail-closed.
case_ "no pull_request run listed and this run is for another head: fail-closed" 1 "$OK" "$T10" ""    "pull_request h0 $T10"
case_ "this run is not a pull_request run: fail-closed"  1 "$OK" "$T10" "$T10@1" "workflow_dispatch h1 $T10"
case_ "this run's created_at unreadable: fail-closed"    1 "$OK" "$T10" "$T10@1" "pull_request h1 null"

echo "selftest: $pass passed, $fail failed"
[ "$fail" = 0 ]
