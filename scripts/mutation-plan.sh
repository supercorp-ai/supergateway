#!/usr/bin/env bash
# Project the large plan as a stream. The per-test candidate lists can be
# orders of magnitude larger than the ownership map needed by the workers.
# The projection goes through a file: Node 24 crashed (SIGSEGV in
# fs.readFileSync(0)) reading it from jq's pipe after a 415 MB plan, while
# the same bytes read from a file were fine.
set -euo pipefail
case "$1" in
  create)
    args=(--plan-shards "$WIDTH")
    if [[ -s mutation-costs.json ]]; then
      echo "Using measured durations for matching mutant IDs"
      args+=(--cost-history mutation-costs.json)
    fi
    ;;
  remaining) args=(--shard-plan mutation-state/plan.json) ;;
  *) exit 1 ;;
esac
plan=$(mktemp)
trap 'rm -f "$plan"' EXIT
npx -y "$SUPERCOV" runs "$2" mutants test --diff "$BASE" --plan --json "${args[@]}" |
  jq -ecn --stream 'fromstream(inputs | select(
    (.[0] | length) == 1 or .[0][0] == "shardPlan" or
    .[0][0] == "remainingShards" or .[0][0] == "summary"
  )) | {shardPlan, summary, remainingShards}' > "$plan"
node scripts/mutation-plan.mjs "$1" "$plan"
