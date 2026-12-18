#!/usr/bin/env bash
# Reads a pull request once with gh, saves the raw responses to .dev-work/pr.json and prints review-wf's args.
#
#   pr-snapshot.sh <pr-number> <owner/name> <reviewer> <login> [<login>...]
#
# Run from the review worktree with the PR's head checked out. On success stdout is exactly the args JSON (metadata,
# dev-work's marker strings and paths, never a body) and .dev-work/pr.json holds
#   { "pr": <gh pr view>, "files": [REST files without patch], "reviews": [GraphQL review nodes],
#     "threads": [GraphQL thread nodes], "conversation": [REST issue comments] }.
# On failure it prints a one-line reason on stderr, nothing on stdout, and leaves pr.json as it was.
#
# The marker rule is in dev-work-mark.jq, which pr-late-comments.sh loads too.
#
# It needs only gh and git: each --jq program prints one tab-tagged line per item (raw<TAB>json for pr.json,
# meta<TAB>json for args, and a few more tags), and the lines are grouped by tag with grep, cut and paste.
# Every --jq program also runs under standalone jq 1.6+, which tests/fixtures/fake-gh uses to stand in for gh.
set -euo pipefail

die() { printf '%s\n' "$1" >&2; exit 1; }

usage='usage: pr-snapshot.sh <pr-number> <owner/name> <reviewer> <login> [<login>...]'
[ $# -ge 4 ] || die "$usage"
number=$1 repo=$2 reviewer=$3
shift 3
login_re='^[A-Za-z0-9_-]+(\[bot\])?$'
sha_re='^[0-9a-f]{40}$'
[[ $number =~ ^[0-9]+$ ]] || die "not a pull request number: $number"
[[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "not a repository (owner/name): $repo"
[[ $reviewer =~ $login_re ]] || die "not a GitHub login: $reviewer"
for login in "$@"; do [[ $login =~ $login_re ]] || die "not a GitHub login: $login"; done
# Every login in args is in GraphQL's form, where a bot's login has neither the [bot] that REST and `gh api user` add
# nor the app/ that gh pr view adds, so the reviewer and the logins match the authors they are compared with.
reviewer=${reviewer%\[bot\]}
logins=()
for login in "$@"; do logins+=("${login%\[bot\]}"); done

# A .dev-work the PR itself tracks would be taken for the design and written through; refuse to review such a PR.
# Top-level names are matched without regard to case: a case-insensitive checkout (macOS) turns .DEV-WORK into .dev-work.
! git ls-tree --name-only HEAD | grep -qix '\.dev-work' || die "the pull request tracks .dev-work/; review it by hand"
[ ! -L .dev-work ] || die ".dev-work is a symlink; review the pull request by hand"
mkdir -p .dev-work
[ ! -L .dev-work/design.md ] || die ".dev-work/design.md is a symlink; review the pull request by hand"
work=$(mktemp -d .dev-work/snapshot.XXXXXX)
trap 'rm -rf "$work"' EXIT

# Runs gh with its output in $work/<name>; on failure, stops with gh's error on one line.
call() {
  local name=$1
  shift
  if ! gh "$@" >"$work/$name" 2>"$work/err"; then
    local err
    err=$(tr '\n' ' ' <"$work/err")
    err=${err% }
    die "gh $1 $2 failed: ${err:-no error message}"
  fi
}
# The lines of a call's output tagged <tag>, without the tag. A tag with no lines is not an error.
tagged() { { grep "^$1"$'\t' "$work/$2" || true; } | cut -f2-; }
# Those lines joined into the inside of a JSON array.
joined() { tagged "$1" "$2" | paste -sd, -; }
# The same, one item per line with the commas at line ends, for the inside of a JSON array in pr.json.
lined() { tagged "$1" "$2" | sed '$!s/$/,/'; }
# A string as a JSON string. Only for text with no control characters.
json_str() {
  local s=${1//\\/\\\\}
  printf '"%s"' "${s//\"/\\\"}"
}
# The marker rule (dw_mark, dw_mark_name), prepended to every --jq program that reads a marker.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DW=$(<"$here/dev-work-mark.jq")

# The time before the first read: review-wf's last step fetches the comments made after it.
late_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

call view pr view "$number" --repo "$repo" \
  --json number,url,title,body,author,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository,state \
  --jq '"raw\t\(tojson)", "head\t\(.headRefOid)", "base\t\(.baseRefOid)", "author\t\(.author.login | if type == "string" then sub("^app/"; "") else null end | tojson)"'
head=$(tagged head view)
base_ref=$(tagged base view)
[[ $head =~ $sha_re && $base_ref =~ $sha_re ]] || die "gh pr view returned no head or base commit"
[ "$(git rev-parse HEAD)" = "$head" ] || die "the PR's head moved while it was read; run again"

call files api "repos/$repo/pulls/$number/files" --paginate \
  --jq '.[] | "raw\t\(del(.patch, .contents_url, .raw_url, .blob_url) | tojson)", "meta\t\(.filename | tojson)"'

call reviews api graphql --paginate -f owner="${repo%%/*}" -f name="${repo#*/}" -F number="$number" -f query='
query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviews(first:100, after:$endCursor){ nodes{ id author{login} body state commit{oid} submittedAt createdAt } pageInfo{ hasNextPage endCursor } }
  } }
}' --jq "$DW"'
  .data.repository.pullRequest.reviews.nodes[] | dw_mark as $mark
  | "raw\t\(tojson)",
    (if .state == "PENDING" then "pending\t1" else empty end),
    (if ($mark != null and ($mark | dw_mark_name) == "dev-work:review") then
      "meta\t\({ author: .author.login, commit: .commit.oid, submitted_at: .submittedAt, created_at: .createdAt, mark: $mark } | tojson)",
      (if .submittedAt and .author.login then "round\t\(.submittedAt)\t\(.author.login)\t\(.commit.oid // "none")" else empty end)
    else empty end)'
if grep -q $'^pending\t' "$work/reviews"; then
  die 'A pending review is waiting on this pull request; submit or delete it first.'
fi

call threads api graphql --paginate -f owner="${repo%%/*}" -f name="${repo#*/}" -F number="$number" -f query='
query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first:100, after:$endCursor){ nodes{ id isResolved resolvedBy{login} path line comments(first:100){ nodes{ id author{login} body createdAt url } } } pageInfo{ hasNextPage endCursor } }
  } }
}' --jq "$DW"'
  .data.repository.pullRequest.reviewThreads.nodes[]
  | "raw\t\(tojson)",
    "meta\t\({ id, url: (.comments.nodes[0].url // ""), resolved: .isResolved, resolved_by: .resolvedBy.login,
      comments: [.comments.nodes[] | { author: .author.login, created_at: .createdAt, mark: dw_mark }] } | tojson)"'

call conversation api "repos/$repo/issues/$number/comments" --paginate --jq '.[] | "raw\t\(tojson)"'

# since: the newest round by the reviewer or a login, when its commit can be fetched and is in the head's history.
# A round line is submitted<TAB>author<TAB>commit, with "none" for a missing commit.
ours() {
  local login
  for login in "$reviewer" "${logins[@]}"; do [ "$1" = "$login" ] && return 0; done
  return 1
}
commit=''
while IFS=$'\t' read -r submitted author oid; do
  if ours "$author"; then commit=$oid; fi
done < <(tagged round reviews | LC_ALL=C sort)
since=null
if [[ $commit =~ $sha_re ]]; then
  git fetch -q origin "$commit" 2>/dev/null || true
  if git cat-file -e "$commit^{commit}" 2>/dev/null && git merge-base --is-ancestor "$commit" HEAD 2>/dev/null; then
    since="\"$commit\""
  fi
fi

git fetch -q origin "$base_ref" 2>/dev/null || true
base=$(git merge-base HEAD "$base_ref" 2>/dev/null) || die "no merge base between the head and $base_ref"

if ! command -v codex >/dev/null 2>&1; then
  codex='{"available":false,"reason":"not installed"}'
elif status=$(codex login status 2>&1); then
  codex='{"available":true,"reason":""}'
else
  reason=$(printf '%s' "${status%%$'\n'*}" | tr -d '\000-\037\177')
  codex="{\"available\":false,\"reason\":$(json_str "${reason:-not signed in}")}"
fi

design=''
if [ -f .dev-work/design.md ]; then design='.dev-work/design.md'; fi
# The design's robustness level, for the review workflow's snapshot. Only a line of its own sets it, so prose or
# backticks that quote the line never do. With no design, or no such line, it is production. Execute does not read
# the design for this: it takes the level as its robustness argument.
robustness=$({ grep -m1 -oE '^Robustness:[[:space:]]*(prototype|personal|production)[[:space:]]*$' .dev-work/design.md 2>/dev/null || true; } \
  | sed -E 's/^Robustness:[[:space:]]*([a-z]+).*/\1/')
robustness=${robustness:-production}
logins_json=$(printf ',"%s"' "${logins[@]}")

{
  # One item per line, so an agent can page through the file and search it for a thread id.
  printf '{"pr":%s' "$(tagged raw view)"
  for key in files reviews threads conversation; do
    printf ',\n"%s":[\n%s\n]' "$key" "$(lined raw "$key")"
  done
  printf '}\n'
} >"$work/pr.json"
mv "$work/pr.json" .dev-work/pr.json

printf '{"pr":{"head":"%s","base":"%s","files":[%s],"author":%s},"since":%s,"rounds":[%s],"threads":[%s],' \
  "$head" "$base" "$(joined meta files)" "$(tagged author view)" "$since" "$(joined meta reviews)" "$(joined meta threads)"
printf '"paths":{"pr":".dev-work/pr.json","design":"%s"},"logins":[%s],"reviewer":"%s","codex":%s,"robustness":"%s",' \
  "$design" "${logins_json#,}" "$reviewer" "$codex" "$robustness"
late_command="$here/pr-late-comments.sh $number $repo $late_at"
printf '"late":{"at":"%s","command":%s}}\n' "$late_at" "$(json_str "$late_command")"
