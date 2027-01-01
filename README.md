# dev-work

dev-work is a Claude Code plugin for doing development work with agents. You describe a change and work out its design with Claude. dev-work then plans and implements the change, reviews the result, and opens a pull request for you to review and merge. It can also review a pull request, and re-review it after the author's fixes.

It draws on two other plugins:

- [Superpowers](https://github.com/obra/superpowers) is where the development process comes from: brainstorming a design, writing a plan, and implementing the plan task by task with a separate agent reviewing each task. dev-work carries its own adapted copies of those skills and prompts, so Superpowers doesn't need to be installed, and it makes the decisions that Superpowers normally asks a person to make.
- [ai-workspace](https://github.com/sebmartin/ai-workspace-plugin) organizes long-running work into threads. A thread is a folder of markdown files for one topic: notes from past sessions, decisions, todos and other documents. Threads live in a directory called the workspace. In dev-work, each piece of work starts as a todo in a thread, and its design is saved in the same thread.

## How it works

There are three commands.

```mermaid
sequenceDiagram
    actor You
    participant T as Thread
    participant D as Design
    participant C as Design checker
    participant O as Orchestrator
    participant W as Workflow agents
    participant G as GitHub

    You->>D: /dev-work:design with a todo
    D->>T: Read notes, decisions and research
    loop Until you say to write it up
        D->>You: One topic at a time, with a worked-out proposal
        You-->>D: Decisions, and when to move on
        D->>T: Update the draft
    end
    You->>D: Write it up
    D->>C: Can a builder plan from this?
    C-->>D: Questions only you can answer
    D->>You: Those questions, and the calls it made
    You-->>D: Answers, then approval
    D->>T: Save the design and the session

    You->>O: /dev-work:develop with the todo
    O->>O: New worktree, enter it
    O->>W: Launch the execute workflow with paths to the design
    W->>W: Write a plan from the design, check it for conflicts
    loop Each task in the plan
        W->>W: Implement, review, check
        opt Findings, up to 5 fix rounds
            W->>W: Fix, then review the fix
        end
    end
    W->>W: Review the whole branch
    W->>W: Route each finding by the robustness level
    opt Blocked findings, up to 5 fix rounds
        W->>W: Fix, then review the fix
    end
    opt A blocked finding still open
        W->>W: Builder's case, then the arbiter rules once
    end
    alt A finding the arbiter held, or a fix that needs a design change
        W-->>O: ⏸ Pause with a question
        O->>T: Log the pause
        O->>You: Put the question to you
        You-->>O: Your answer
        O->>W: Re-plan on the same branch
    else Otherwise
        W->>W: Write the PR description
        W-->>O: Result and PR text
        O->>G: Push the branch, open a pull request
        O->>T: Log the run, the PR link and the backlog
        loop Each time you leave review comments
            You->>G: Review comments
            You->>O: /dev-work:develop with the todo
            O->>W: Launch a revision with your comments
            W->>W: Answer each thread, fix what is blocked, review the fix
            W-->>O: Changes and replies
            O->>G: Push, reply to each comment
            O-->>You: What changed
        end
        You->>G: Merge
        You->>O: /dev-work:develop with the todo
        O->>T: Close the todo, save the session
    end
```

`/dev-work:design <todo>` is the part you do with Claude, adapted from Superpowers' brainstorming. Claude works as a thinking partner: it checks the part of the design you bring, works out proposals for the rest, and takes the big questions with you one topic at a time. You decide when a topic is done. What's decided and what's left are kept in a draft, `design-draft.md`, so you can stop partway and run the command again later to pick it up. It writes the design (what to build and why, the decisions made, and the acceptance criteria) only when you say to. A separate agent then checks that the design is complete enough to plan from. The design is saved in the thread, in a folder for this piece of work, `artifacts/dev-work/<date>-<todo>/`, linked from the todo. `/dev-work:develop` won't build the design while the draft is still there, which is until you approve it. Nothing is written to the code repository. The thread's session is saved when you approve the design, and again when `/dev-work:develop` closes the todo.

`/dev-work:develop <todo>` does the rest. It asks you only when a decision is expensive to reverse or would grow the work beyond the design, and then it pauses on that question with everything it has built kept. The Claude session you run it in becomes the orchestrator: it does the parts that touch you, the thread and GitHub, and a workflow of separate agents does the building.

1. It creates a git worktree on a branch of its own for the todo, under the repository's `.claude/worktrees/`, and moves the orchestrator into it.
2. It writes the design (as `.dev-work/design.md`) and the other documents the workflow needs to `.dev-work/` in the worktree, and launches a dynamic workflow called `execute` with the paths and content hashes of those files. The workflow plans the design, then builds it the way Superpowers' subagent-driven-development skill describes: for each task, one agent implements it, another reviews it, and a third checks anything the reviewer couldn't verify, with up to five rounds of fixes. Questions that Superpowers would normally leave to a person are decided by a separate agent. What's cheap to reverse it decides and records with its reason. What's expensive to get wrong, or would grow the work beyond the design, it asks you about, and the run pauses on that question with everything it has built kept. After the last task, the whole branch is reviewed once more. Every reviewer reports failures, never fixes: each finding states what goes wrong, with a kind, a severity and a likelihood, and code routes it to a disposition (see below). Blocked findings are fixed and the fix re-reviewed, for up to five rounds. For a blocked finding still open after that, the builder makes its case and an independent arbiter agent rules once. If the arbiter accepts the case, the finding is re-routed, and both reasons appear in the pull request. If it holds the finding, or the fix needs a design decision, the run pauses with a ⏸ message and asks you. Only then does an agent write the pull request description. While the run builds, the progress view shows each task as `Build step <i>/<N>: <label>`.
3. It reads the commit messages and the description for anything private, pushes the branch and opens the pull request.
4. It records the run, the pull request link and what it found but didn't fix in a `log.md` next to the design, and, once the run ends with a pull request, removes the worktree. A paused run keeps its worktree. The branch stays, so you can check it out to try the change; a revision recreates the worktree.

Inside the workflow, relayed documents (the design, the pull request template, the old plan, the decision, the pull request description) are files in the worktree, and prompts name them by path and hash. Each agent gets the rest of the instructions and context it needs in its prompt and returns its results directly. dev-work's prompts for the implementer and the reviewers are adapted from Superpowers' own.

You review the pull request and merge it yourself. The pull request holds the full record of the work for reviewers and later readers; the log in the thread is the short local trail that points to it, including a line for each revision.

`/dev-work:review <PR>` reviews a pull request, yours or someone else's. The first run is a full review. Later runs check the author's fixes, reply in each finding's thread, and review what changed since the last round. A run with nothing new (the same head and no new comment) posts nothing and returns `no_change`. A rebased PR gets a full review.

### Findings and dispositions

A finding states a failure: what goes wrong, and for whom. It has a kind (`defect`, `completeness`, `robustness` or `maintainability`), a severity (`high`, `medium` or `low`) and a likelihood (`likely`, `plausible` or `remote`). It never carries a fix or a prescribed change. Code, not an agent, turns these into one of five dispositions:

- **blocked**: the author has to deal with it before the PR is ready. It counts towards the verdict.
- **raised**: the reviewer expects a fix. The author fixes it or declines with a reason. It is not verified and never blocks.
- **polish**: a small improvement offered as a GitHub suggestion. It is never counted and never blocks. If it is declined, it is settled.
- **backlog**: kept for later and never blocking. A review lists it in the review summary under a collapsed `For later (n)` part. A build counts it on the report's `For later` line and records it on the develop log's Not fixed list, and from there you can keep it as a todo.
- **drop**: discarded.

The disposition is set once, when the finding is first posted (or first reported in a build), and is stored and shown from then on. It changes only when a later reply changes the severity or likelihood on new facts.

### The robustness level

How much a finding matters depends on what the change is for. The design carries a line of its own, `Robustness: prototype`, `Robustness: personal` or `Robustness: production`, and `/dev-work:design` asks you to confirm it. The develop skill reads that line from the staged design and passes the level to the execute workflow as its `robustness` argument, which has no default: develop refuses to launch unless the design has exactly one such line, `Robustness:` followed by one of the three levels. For a review, with no design or no such line, the level is `production`. Only a line that starts with `Robustness:` counts; the word in prose or backticks does not.

Three routing tables turn severity and likelihood into a disposition. In each cell the columns are likely, plausible, remote.

| Severity | personal | production | prototype |
|---|---|---|---|
| high | blocked, blocked, raised | blocked, blocked, raised | blocked, blocked, raised |
| medium | blocked, blocked, backlog | blocked, blocked, raised | blocked, raised, drop |
| low | raised, backlog, drop | raised, backlog, drop | drop, drop, drop |

### The comment and its marker

Each finding comment opens with its disposition, so it reads at a glance:

- `🛑 **Blocked** · Defect · High, plausible: <headline>`
- `🙋 **Raised** · Completeness · Medium, likely: <headline>`
- `💅 **Polish**: <text>`

Each comment ends with an invisible marker, `<!-- dev-work:review round=<n> disposition=<d> kind=<k> severity=<s> likelihood=<l> -->`; a polish comment records `disposition=polish` only. Code reads the markers, never the emoji or the visible words, and the latest marker in a thread that holds a disposition is the one in force.

### The verdict

The verdict is decided in code from the dispositions of open threads: `needs_work` when any blocked thread is open, `needs_human` when no blocked thread is left but a thread needs a person's judgement, a thread you started is waiting on your answer, or the limit on full passes stopped one that was needed, and `ready_to_merge` otherwise. Raised and polish threads never block. A thread you start on a PR is read as blocked whatever it opens with; the reviewer answers it in later rounds, and it is resolved once settled on your own PRs. A thread you start and then resolve yourself counts as closed. Other people's threads, and comments outside threads, are read as context, never as findings.

### Rounds

A full pass runs several reviewers and a consolidator, and Codex when it is installed and signed in. Later rounds are lighter: a verifier checks the author's fixes and replies in each thread, and a tracer (on Opus) follows how the changed code is used and reports what this round's changes break. The tracer can ask for a full pass when the change has grown beyond what the first review saw. There are at most two full passes per PR, the first round included. A comment made while a round runs is read by a late-comment check as the round's last step. It drops no finding, whoever wrote the comment; a reply from you made during the round is folded into the reviewer's answer in that thread, and when that answer would have settled the thread it is posted as still open and the thread stays unresolved. A comment made while the author is working belongs to the next round. Backlog findings get no comment of their own; each round's summary lists them under `For later`, and develop carries them to the log's Not fixed list.

Each round is posted as one review: findings inline, a short summary with a recap of the round, the verdict and a footer line. The summary's marker records the round, whether it was a full pass, the verdict and `auto_rounds_left` (no status). Three automatic rounds are allowed since the latest full pass, and at 0 the summary says later rounds wait for you. That is a flag for a later automatic loop, not a verdict, and the reviewer keeps reviewing when it is run again. On your own PRs the review is submitted as a `COMMENT`, never an approval or a request for changes, and threads whose fixes hold are resolved. On anyone else's PR the review is saved as a pending draft for you to read and submit, settled threads get a reply starting `✅ Settled`, and none is resolved. Polish items are posted as multi-line GitHub suggestions. Your GitHub logins are read from `dev-work/review-logins` in the Claude Code configuration directory (`~/.claude` unless `$CLAUDE_CONFIG_DIR` is set), one per line, with blank lines and lines starting with `#` ignored. When the file is missing, the active `gh` account is used, and the command stops if that account is a bot.

The PR is read once by a script into `.dev-work/pr.json` in the review worktree, which the agents read; only its metadata goes into the launch.

A session plays one role: a session that has run `/dev-work:develop` does not run `/dev-work:review`, and the other way round, so a reviewer never grades its own work.

## Keeping thread content private

Threads can hold private notes, so the agents that write code are not given them. They see only the worktree and what their prompts give them. They run as a dedicated agent type, `dev-work:worker`, which can't use the ai-workspace tools. The workflow's agents get a copy of the design in the worktree and nothing else from the thread. Commit messages and pull request text are written by those agents, so someone who has never seen the thread can follow them, and the orchestrator reads them before they go out.

## Requirements

- Claude Code, with dynamic workflows enabled.
- The ai-workspace plugin.
- The GitHub CLI (`gh`), signed in.
- Codex CLI (optional), installed and signed in, for a second opinion in full review passes.

## Install

```
/plugin marketplace add sebmartin/dev-work
/plugin install dev-work@dev-work
```

## Usage

Run the design step in a session with the todo's thread resumed. It can start anywhere:

```
/dev-work:design <todo>
```

If you leave out the todo, `/dev-work:design` and `/dev-work:develop` take the one you were most recently discussing, say which one they picked and carry on. They ask only when the conversation and the resumed thread don't settle it.

Develop needs a session started in a directory that contains the repository: the folder that holds your repositories, or the repository itself. If the design session started there, run develop in it. Otherwise start a new session there and resume the thread first:

```
/dev-work:develop <todo>
```

To review a pull request, run the review command in a session started in a directory that contains the repository. If the PR belongs to a todo developed with dev-work, resume the todo's thread first so the review can use its design:

```
/dev-work:review <PR number or URL>
```

Run it again after the author pushes fixes or replies. Each run is one round. If you leave out the PR, it takes the one you most recently reviewed or discussed, or the PR of the todo you were discussing, and asks only when it can't tell. The run ends with a few fixed lines: the round and commit range, the verdict, what waits on fixes, what needs you, and the cost.

You can follow a develop run with `/workflows`. It ends with a pull request, with a question for you, or with a report explaining why it failed. Run the same command again later and develop picks up where the todo stands:

- **After you review the pull request** and leave comments or ask for changes, develop answers each thread as a discussion: it fixes what is blocked on the same branch, has the fixes reviewed, and where it disagrees it says so with its reason instead of changing the code. A clear edit you ask for (reword, delete, a suggested change) is applied as asked, with no failing test first. A comment that weighs something up gets develop's view as a reply, which ends with develop's own marker so the reviewer never reads it as your words. It pushes and replies to your comments without asking, then reports what changed. It stops without replying if a commit message holds something private or GitHub rejects the push. The commits stay on the local branch, and once the cause is fixed, running the command again takes up the same comments and publishes them. Each reply goes in its comment's thread and ends with an invisible marker so `/dev-work:review` can tell develop's replies from a person's. develop never resolves a thread, and it skips threads the reviewer has settled and the reviewer's round summaries, reading a settled thread again only when you've replied in it. A revision with only polish suggestions left ends `ready_to_merge`. If you have the branch checked out somewhere at the time, it asks you to switch away first. A worktree dev-work left behind, from an older version or an interrupted run, is removed for you as long as it holds no uncommitted changes.
- **If a run failed or was interrupted,** resume the session that ran it and run the command again: completed steps aren't redone. A failed run that can't be resumed is re-planned on the same branch, not rebuilt on a new one.
- **If a run paused with a question,** its question is asked in the develop session. You answer there, develop records the answer in the design's decision log and re-plans on the same branch, keeping the tasks that still hold. You can instead rework the design with `/dev-work:design` and run develop again. A revision can pause the same way, with a ⏸ message. Your answer is recorded, and the revision runs again on the same branch with the same feedback; nothing already pushed is rewritten.
- **After you merge,** it lists the backlog items the log recorded as not fixed, asks which to keep as todos, retires the todo and saves the thread's session. The branch is kept. If you closed the pull request without merging, it asks whether to retire or park the todo, then saves the session.

While a run is building, the plan it's working from is in the worktree at `.dev-work/implementation-plan.md`; when the run ends it's copied next to the design as `implementation-plan.md`. A re-plan keeps the superseded plan as `implementation-plan-<n>.md`.

To see where a piece of work stands, open its `log.md`: the status, the pull request, and a dated history with a line for each time develop ran, revisions included.

Pull request descriptions are kept short, about 300 words: what changes and why, the decisions a reviewer might question, what a reviewer would expect but won't find, and how it was tested, leaving out any section with nothing to say. Every description ends with a line saying it was written by agents with dev-work. Replies to review comments are a line or two each and start with what happened: fixed (with the commit), not changed (with the reason), partly, or a question back.

If the repository has no pull request template, develop uses its own, `templates/pr-template.md`. To use your own instead, put it at `~/.claude/dev-work/pr-template.md`. The length and the closing line apply whichever template is used.
