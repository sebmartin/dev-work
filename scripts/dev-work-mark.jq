# The dev-work marker rule, shared by pr-snapshot.sh and pr-late-comments.sh; readMark in workflows/review-wf.js is
# the same rule, and tests/marker-cases.mjs holds the cases all three must agree on.
def dw_mark_name: ltrimstr("<!--") | rtrimstr("-->") | [splits("[ \t\n\r\f\u000b]+") | select(. != "")] | .[0]
  | if . == "dev-work:review" or . == "dev-work:develop" then . else null end;
def dw_mark: [(.body // "") | scan("<!--[\\s\\S]*?-->") | select(dw_mark_name != null)] | last;
