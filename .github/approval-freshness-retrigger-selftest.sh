#!/usr/bin/env bash
# Self-test for .github/workflows/approval-freshness-retrigger.yml (AF-ISO-02, 2026-12-28).
# Runs the workflow's own `run:` block against a mocked `gh` and checks which runs it re-runs.
# Usage: bash .github/approval-freshness-retrigger-selftest.sh [path/to/approval-freshness-retrigger.yml]
set -uo pipefail
wf_file=${1:-.github/workflows/approval-freshness-retrigger.yml}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
python3 - "$wf_file" >"$work/run.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1]))
print(doc["jobs"]["approval-freshness-retrigger"]["steps"][0]["run"])
PY
[ -s "$work/run.sh" ] || { echo "selftest: cannot extract the run block from $wf_file"; exit 2; }
# RUNS: pull_request runs of approval-freshness.yml on h1, as "id@pr,pr" (live pull_requests[]; empty = closed/fork).
jqarg() { while [ $# -gt 0 ]; do [ "$1" = --jq ] && { printf '%s' "$2"; return; }; shift; done; }
gh() {
  case "$*" in
    *"-X POST"*"/rerun"*) local s="$*"; s=${s##*runs/}; echo "${s%%/*}" >>"$RERUNS" ;;
    *"actions/workflows/approval-freshness.yml/runs"*"head_sha=h1"*)
      for r in $RUNS; do jq -nc --arg i "${r%%@*}" --arg p "${r#*@}" \
        '{id:($i|tonumber),status:"completed",pull_requests:[$p|split(",")[]|select(.!="")|{number:tonumber}]}'
      done | jq -sc '{workflow_runs:.}' | jq -r "$(jqarg "$@")" ;;
    *) echo "unmocked: gh $*" >&2; return 1 ;;
  esac
}
export -f gh jqarg
pass=0; fail=0
case_() { # name want_rc want_reruns runs [pr]
  local name=$1 want=$2 want_re=$3
  export RERUNS="$work/reruns"; : >"$RERUNS"
  RUNS=$4 PR=${5:-1} REPO=o/r HEAD_SHA=h1 bash "$work/run.sh" >"$work/out" 2>&1; local rc=$?
  local got; got=$(sort -n "$RERUNS" | tr '\n' ' ' | sed 's/ $//')
  if [ "$rc" = "$want" ] && [ "$got" = "$want_re" ]; then pass=$((pass+1)); echo "ok   $name (rc=$rc reruns=[$got])"
  else fail=$((fail+1)); echo "FAIL $name: rc=$rc want=$want reruns=[$got] want=[$want_re] :: $(tail -1 "$work/out")"; fi
}
case_ "re-runs this PR's run"                                   0 "11"    "11@1"
case_ "re-runs every run of this PR (one push, two runs)"       0 "11 12" "11@1 12@1"
case_ "leaves another open PR's run on the same SHA alone"      0 "11"    "11@1 21@2"
case_ "leaves a closed PR's run (empty pull_requests[]) alone"  0 "11"    "11@1 31@"
case_ "only another PR's run exists: fails, re-runs nothing"    1 ""      "21@2"
case_ "no run at all: fails, re-runs nothing"                   1 ""      ""
case_ "bad PR number: fails, re-runs nothing"                   1 ""      "11@1" "1)or(true"
echo "selftest: $pass passed, $fail failed"
[ "$fail" = 0 ]
