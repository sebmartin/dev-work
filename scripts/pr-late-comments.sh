#!/usr/bin/env bash
# Fetches the comments made on a pull request after a time, for review-wf's last step.
#
#   pr-late-comments.sh <pr-number> <owner/name> <since-ISO>
#
# Run from the review worktree. On success stdout is exactly
#   {"checked_at":"<ISO taken before the first gh call>","comments":[{"kind":"review"|"issue","id":<int>,
#     "in_reply_to":<int|null>,"author":<login|null>,"created_at":"<ISO>","url":"<html_url>","mark":<string|null>}]}
# with only the comments whose created_at is strictly after <since> (the API's since= filters by update time, so the
# filter is repeated here), and .dev-work/late.json holds their bodies as
#   { "review_comments": [REST pull comments], "conversation": [REST issue comments] }.
# A login loses a trailing [bot]. On any failure it prints a one-line reason on stderr, nothing on stdout, and leaves
# late.json as it was.
#
# The marker rule is in dev-work-mark.jq, shared with pr-snapshot.sh.
# Same conventions as pr-snapshot.sh: only gh and git, and --jq programs that also run under standalone jq 1.6+.
set -euo pipefail

die() { printf '%s\n' "$1" >&2; exit 1; }

usage='usage: pr-late-comments.sh <pr-number> <owner/name> <since-ISO>'
[ $# -eq 3 ] || die "$usage"
number=$1 repo=$2 since=$3
[[ $number =~ ^[0-9]+$ ]] || die "not a pull request number: $number"
[[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "not a repository (owner/name): $repo"
[[ $since =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]] || die "not a time (YYYY-MM-DDTHH:MM:SSZ): $since"
# GitHub's times have whole seconds, so a fraction is dropped for the comparison.
since=${since%%.*}
[[ $since == *Z ]] || since=${since}Z

# The time before the first gh call, so a comment made while this runs is read by the next check.
checked_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

[ ! -L .dev-work ] || die ".dev-work is a symlink; review the pull request by hand"
mkdir -p .dev-work
work=$(mktemp -d .dev-work/late.XXXXXX)
trap 'rm -rf "$work"' EXIT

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
tagged() { { grep "^$1"$'\t' "$work/$2" || true; } | cut -f2-; }
joined() { tagged "$1" "$2" | paste -sd, -; }
lined() { tagged "$1" "$2" | sed '$!s/$/,/'; }
# The marker rule (dw_mark), the one pr-snapshot.sh loads, prepended to the --jq programs below.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DW=$(<"$here/dev-work-mark.jq")
LOGIN='(.user.login | if type == "string" then sub("\\[bot\\]$"; "") else null end)'

# since is validated above, so it is safe inside the program.
select_late='select(.created_at > "'"$since"'")'
call review api "repos/$repo/pulls/$number/comments?since=$since" --paginate \
  --jq "$DW"'
  .[] | '"$select_late"' | "raw\t\(tojson)",
    "meta\t\({ kind: "review", id, in_reply_to: (.in_reply_to_id // null), author: '"$LOGIN"', created_at, url: .html_url, mark: dw_mark } | tojson)"'
call issue api "repos/$repo/issues/$number/comments?since=$since" --paginate \
  --jq "$DW"'
  .[] | '"$select_late"' | "raw\t\(tojson)",
    "meta\t\({ kind: "issue", id, in_reply_to: null, author: '"$LOGIN"', created_at, url: .html_url, mark: dw_mark } | tojson)"'

{
  printf '{"review_comments":[\n%s\n],\n"conversation":[\n%s\n]}\n' "$(lined raw review)" "$(lined raw issue)"
} >"$work/late.json"
metas=$(printf '%s\n%s\n' "$(tagged meta review)" "$(tagged meta issue)" | { grep -v '^$' || true; } | paste -sd, -)
out=$(printf '{"checked_at":"%s","comments":[%s]}' "$checked_at" "$metas")
mv "$work/late.json" .dev-work/late.json
printf '%s\n' "$out"
