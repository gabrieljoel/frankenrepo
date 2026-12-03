#!/usr/bin/env bash
# Apply the default branch's ruleset (.github/rulesets/main.json) to a GitHub repository.
#
# Without --apply it only prints what it would do and the JSON it would send. It calls `gh api` only with
# --apply, and then creates the ruleset or, if one with the same name exists, replaces it.
#
#   tools/github/apply-ruleset.sh                         # dry run against the origin remote
#   tools/github/apply-ruleset.sh --repo owner/name       # dry run against another repository
#   tools/github/apply-ruleset.sh --approvals 1 --apply   # also require one approving review from anyone
#
# The ruleset requires a pull request, the "qms" and "tests" status checks from the GitHub Actions app
# (.github/workflows/qms.yml and tests.yml), an up-to-date branch, and a code owner's approval for a pull
# request that touches the gate (.github/CODEOWNERS: CI, the engine, the policy files). It forbids force
# pushes and deleting the branch, and nobody may bypass it. --approvals sets how many approving reviews every
# pull request needs on top of that (0 by default: the human approval lives in the change record).
# --no-code-owner-review turns the code owner rule off. Only a project with one person should use it: GitHub
# does not count an author's approval of their own pull request, so one person cannot approve a pull request
# that touches the gate. Without the rule, a pull request that adds a workflow with a job named "qms" may
# satisfy the required check (README, "What is enforced, and what is not").
# Rulesets need a public repository, or a private one on a plan that includes them.
set -euo pipefail

API_VERSION="2026-03-10" # the latest GitHub REST API version, checked against docs.github.com in December 2026
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FILE="$ROOT/.github/rulesets/main.json"
REPO=""
APPROVALS=""
CODE_OWNERS=""
APPLY=0

usage() {
  # The header comment, from line 2 to the first line that is not a comment.
  awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:?--repo needs owner/name}"; shift 2 ;;
    --approvals) APPROVALS="${2:?--approvals needs a number from 0 to 10}"; shift 2 ;;
    --no-code-owner-review) CODE_OWNERS="off"; shift ;;
    --file) FILE="${2:?--file needs a path}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "apply-ruleset: unknown option $1. Run with --help." >&2; exit 2 ;;
  esac
done

command -v node >/dev/null || { echo "apply-ruleset: node is needed to read the ruleset JSON." >&2; exit 1; }
[ -f "$FILE" ] || { echo "apply-ruleset: no ruleset at $FILE." >&2; exit 1; }

# The repository: --repo, else the origin remote (git@github.com:owner/name.git or https://github.com/owner/name).
if [ -z "$REPO" ]; then
  REMOTE="$(git -C "$ROOT" remote get-url origin 2>/dev/null || true)"
  REPO="$(printf '%s' "$REMOTE" | sed -E -n 's#^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)([^/]+/[^/]+)$#\2#p' | sed -E 's#\.git$##')"
fi
if [ -z "$REPO" ] && [ "$APPLY" -eq 1 ]; then
  echo "apply-ruleset: cannot tell which repository. Pass --repo owner/name, or add a GitHub origin remote." >&2
  exit 1
fi
if [ -z "$REPO" ]; then
  echo "No GitHub origin remote found; showing the plan for <owner>/<name>. Pass --repo owner/name to name it."
  echo
  REPO="<owner>/<name>"
elif ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
  echo "apply-ruleset: \"$REPO\" is not owner/name." >&2
  exit 1
fi

# The body to send: the file, with the approval count changed if asked. Node validates the shape we rely on.
BODY="$(node - "$FILE" "$APPROVALS" "$CODE_OWNERS" <<'NODE'
const fs = require('node:fs')
const [file, approvals, codeOwners] = process.argv.slice(2)
const MAX_APPROVALS = 10 // GitHub's limit for required_approving_review_count
const ruleset = JSON.parse(fs.readFileSync(file, 'utf8'))
const fail = (message) => { console.error(`apply-ruleset: ${message}`); process.exit(1) }
if (!/^[\w .-]+$/.test(ruleset.name ?? '') || !Array.isArray(ruleset.rules)) fail(`${file} needs a plain name (letters, digits, space, dot, dash) and a list of rules.`)
const pr = ruleset.rules.find((rule) => rule.type === 'pull_request')
if (approvals !== '') {
  const count = Number(approvals)
  if (!Number.isInteger(count) || count < 0 || count > MAX_APPROVALS) fail(`--approvals must be a whole number from 0 to ${MAX_APPROVALS}.`)
  if (!pr) fail(`${file} has no pull_request rule to set approvals on.`)
  pr.parameters.required_approving_review_count = count
}
if (codeOwners === 'off') {
  if (!pr) fail(`${file} has no pull_request rule to turn code owner review off in.`)
  pr.parameters.require_code_owner_review = false
}
process.stdout.write(JSON.stringify(ruleset, null, 2))
NODE
)"
NAME="$(printf '%s' "$BODY" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).name))')"
SUMMARY="$(printf '%s' "$BODY" | node -e '
let s = ""
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const r = JSON.parse(s)
  const pr = r.rules.find((x) => x.type === "pull_request")
  const checks = r.rules.find((x) => x.type === "required_status_checks")
  const lines = [
    `  applies to: ${(r.conditions?.ref_name?.include ?? []).join(", ") || "(no branches)"}, enforcement ${r.enforcement}`,
    `  bypass: ${r.bypass_actors?.length ? r.bypass_actors.map((a) => a.actor_type).join(", ") : "nobody"}`,
  ]
  if (pr) lines.push(`  pull request required, ${pr.parameters.required_approving_review_count} approving review(s)${pr.parameters.require_code_owner_review ? ", code owner review" : ""}`)
  if (checks) lines.push(`  status checks required: ${checks.parameters.required_status_checks.map((c) => c.context + (c.integration_id ? ` (from app ${c.integration_id})` : " (from any source)")).join(", ")}${checks.parameters.strict_required_status_checks_policy ? " (branch must be up to date)" : ""}`)
  if (r.rules.some((x) => x.type === "non_fast_forward")) lines.push("  force pushes blocked")
  if (r.rules.some((x) => x.type === "deletion")) lines.push("  deleting the branch blocked")
  process.stdout.write(lines.join("\n"))
})')"

echo "Ruleset \"$NAME\" for $REPO (from ${FILE#"$ROOT"/}):"
echo "$SUMMARY"

if [ "$APPLY" -ne 1 ]; then
  echo
  echo "Dry run: nothing was sent. With --apply this would:"
  echo "  1. gh api repos/$REPO/rulesets   (find a ruleset named \"$NAME\")"
  echo "  2. gh api --method PUT repos/$REPO/rulesets/<id>   if it exists, else"
  echo "     gh api --method POST repos/$REPO/rulesets"
  echo "  with this body:"
  echo "$BODY"
  exit 0
fi

command -v gh >/dev/null || { echo "apply-ruleset: the GitHub CLI (gh) is not installed. See https://cli.github.com" >&2; exit 1; }
HEADERS=(-H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: $API_VERSION")

EXISTING="$(gh api "${HEADERS[@]}" --paginate "repos/$REPO/rulesets" --jq ".[] | select(.name == \"$NAME\") | .id" | head -n 1)"
if [ -n "$EXISTING" ]; then
  echo "Replacing ruleset $EXISTING on $REPO."
  printf '%s' "$BODY" | gh api "${HEADERS[@]}" --method PUT "repos/$REPO/rulesets/$EXISTING" --input - --jq '"Updated ruleset \(.id): \(.name), enforcement \(.enforcement)"'
else
  echo "Creating the ruleset on $REPO."
  printf '%s' "$BODY" | gh api "${HEADERS[@]}" --method POST "repos/$REPO/rulesets" --input - --jq '"Created ruleset \(.id): \(.name), enforcement \(.enforcement)"'
fi
