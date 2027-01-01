---
name: review
description: Reviews a pull request with dev-work's review workflow: a full first review, then on each later run checks the author's fixes and replies in each finding's thread and reviews what changed, deciding in code when nothing is left to address. Use when the user types /dev-work:review or asks dev-work to review or re-review a PR.
---

# dev-work: review

You are the orchestrator. You do the parts that touch GitHub and the machine: check the pull request out read-only in its own worktree, run the snapshot script, launch the `review-wf` workflow, read what it wrote for anything private, and post the round. The workflow decides what to review, what is settled and when nothing is left to address. You don't review, read diffs or judge findings.

`/dev-work:review <PR>` is run once per round. `<PR>` is a number or a URL. The repository is the one in the session's directory, or the URL's.

When no PR is named, take the one this conversation most recently reviewed or discussed. Otherwise take the PR of the todo it was most recently discussing, or of the resumed thread's started todo when there is exactly one: the `PR:` line in the todo's loop-folder `log.md`, in that PR's repository. Say which PR you picked in one line and carry on without waiting for a confirmation. Ask only when none of these settles it. Running review again on the same PR means the author has answered and it is ready for another round: go on, and let the workflow say if nothing is new.

## Rules

- **Ask nothing and wait for no one once the PR is known.** The command must run unchanged from a later loop. If something stops the run, report what happened, what was tried and what would fix it.
- **Use `gh` as it is,** with whatever account is active. Never use another account's token, even to read.
- **Never write to the thread.** Nothing from a todo's thread goes on the PR or to an agent, other than the design in section 2.
- **Agents get only what the workflow gives them.** `args` is exactly what `scripts/pr-snapshot.sh` prints. Never give an agent a path into a workspace or a thread.
- **Nothing private on the PR.** Section 5 reads everything before it is posted.

## Role

Before anything else, run `<plugin root>/scripts/session-role.sh review ${CLAUDE_SESSION_ID}` (the plugin root is two levels up from this skill's directory). On a non-zero exit, stop and print its message, doing nothing else. A session that already ran `/dev-work:develop` never reviews, because an agent that wrote the code must not judge it.

## The user's logins

Read `dev-work/review-logins` in the Claude Code configuration directory (`$CLAUDE_CONFIG_DIR`, or `~/.claude`): one GitHub login per line, blank lines and lines starting with `#` ignored. These are the logins the workflow treats as the user's: their PRs get a submitted review and their replies count as the user's.

When the file is missing or empty, use the active account: `gh api user --jq '.login + " " + .type'`. If that login ends with `-bot` or `[bot]`, or its type is `Bot`, stop before reading the PR further and say to list the user's logins in that file.

## 1. Worktree

The worktree is `<repository>/.claude/worktrees/review-<PR number>`.

1. If one was left from an earlier run (it shows in `git worktree list`), remove it first with `git worktree remove --force <path>`. When there is none, skip this step.
2. `git fetch origin refs/pull/<n>/head`.
3. `git worktree add --detach <path> FETCH_HEAD`.
4. Hide `.claude/worktrees/` and `.dev-work/` through the file `git rev-parse --git-path info/exclude` names (add each line that isn't there).
5. Enter it with `EnterWorktree` by path.

Nothing is written in the worktree except `.dev-work/`, and nothing is committed.

Before step 2, check that the PR doesn't bring its own `.dev-work`: `git ls-tree --name-only HEAD | grep -ix '\.dev-work'` must print nothing (the match ignores case, since a case-insensitive checkout turns `.DEV-WORK` into `.dev-work`), and `.dev-work` must not be a symlink. Otherwise stop, say the PR tracks `.dev-work/` and has to be reviewed by hand, and go to step 8 (the snapshot script makes the same check).

## 2. Find the design

Get the PR's branch name with `gh pr view <n> --json headRefName --jq .headRefName`. If it is `dev-work/<todo slug>` or `dev-work/<todo slug>-<n>` and the session has that todo's thread resumed, run `mkdir -p .dev-work` in the worktree, then copy that todo's loop-folder `design.md` to `.dev-work/design.md`. Otherwise copy nothing (the report already says when there is no design).

## 3. Snapshot

In one Bash call, run `<plugin root>/scripts/pr-snapshot.sh <n> <owner/name> <reviewer> <login>...` (the plugin root is two levels up from this skill's directory; `<reviewer>` is `gh api user --jq .login`; the logins are the user's logins above). The script reads the PR once, saves it to `.dev-work/pr.json` and prints the launch `args` on stdout. On a non-zero exit, report its stderr (a pending review included) and go to step 8. You write no GraphQL and map no fields.

## 4. Launch

Note the session's start time, then launch `dev-work:review-wf` with `args` set to the script's stdout, copied exactly. Compose nothing.

## 5. Read every comment

Read every comment in `review` (bodies, replies, summary) for anything private: names of threads, notes or people, or anything that leans on the design to make sense. Fix wording only, never markers, prefixes, the status line or the footer.

## 6. Post the round

When `review` is not null, post it through GraphQL:

1. `addPullRequestReview(pullRequestId, commitOID: review.commit)` makes a pending review. Keep its `pullRequestReview.id`.
2. Each comment goes in with `addPullRequestReviewThread` (`pullRequestReviewId` set to the id from step 1, `path`, `line`, `side: RIGHT`; `subjectType: FILE` when `line` is 0). A comment with `start_line` adds `startLine` (its value) and `startSide: RIGHT`. A comment GitHub rejects for its line is retried file-level on the same path, except one with `polish: true`: that one is dropped, never retried file-level.
3. Each reply goes in with `addPullRequestReviewThreadReply` on its thread, with `pullRequestReviewId` set to the id from step 1. Never leave `pullRequestReviewId` out of either call: without it the comment is posted on its own, outside the pending review.
4. On `event: COMMENT`: `submitPullRequestReview(event: COMMENT, body)`, then `resolveReviewThread` for each of `resolve` and `unresolveReviewThread` for each of `unresolve`.
5. On `event: PENDING`: `updatePullRequestReview(body)` and leave it pending for the user to read and submit.

If any call fails before the submit, delete the pending review (`deletePullRequestReview`) so no half-round is left, and report the failure.

## 7. Report

Print the result's `report` as Markdown, as it is, and never in a code block (a code block shows no links, and single newlines can run together). The only change you make to it: in the first line, turn the commit range `<from>..<to>` into a link to `https://github.com/<owner>/<repo>/pull/<n>/files/<from>..<to>` (the short SHAs as printed). When a review was posted, add the list item `- Review: [<link text>](<review URL>) (submitted)` or `- Review: [<link text>](<review URL>) (saved as a draft)`. Then add `- Cost: <the duration the session measured>, <output_tokens rounded to thousands>k output tokens`. Add no JSON line. A `failed` result's `report` already names its stage and error.

## 8. Leave

Whatever the outcome, leave the worktree with `ExitWorktree` and `keep`, then `git worktree remove --force <path>`.
