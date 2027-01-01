import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const SKILL = read('skills/develop/SKILL.md'), README = read('README.md')
const DESIGN = read('skills/design/SKILL.md')
test('develop says revision for its own turn on feedback', () => {
  for (const [name, text] of [['SKILL', SKILL], ['README', README]]) {
    assert.doesNotMatch(text, /review round <n>|dev-work:develop round=|Paused in review round|paused review round/i, name)
  }
  assert.match(SKILL, /Paused in revision <n>: /)
  assert.match(SKILL, /<date>, revision <n>: answers review <k>/)
  assert.match(SKILL, /<!-- dev-work:develop revision=<n> status=<status> answer=<answer> -->/)
  assert.match(SKILL, /revision: <n>/)
  assert.match(README, /### Rounds/)
})
test('the plugin version is 0.9.0', () => { assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, '0.9.0') })
test('develop publishes a revision without asking, after the privacy read', () => {
  assert.doesNotMatch(SKILL, /ask whether to push|If they say yes: read the replies/)
  assert.doesNotMatch(README, /asks before pushing|What changed, push\?/)
  const step5 = SKILL.split('\n').find(l => l.startsWith('5. Publish the revision without asking.'))
  assert.ok(step5, 'no publish step')
  assert.match(step5, /read the message of every commit the push would publish \(`git log origin\/<branch>\.\.HEAD`/)
  assert.match(step5, /the replies and any new `pr_body` for anything private/)
  assert.match(step5, /Fix the wording of a reply or the description yourself\./)
  assert.match(step5, /If a commit message carries something private, stop before pushing and report which commit it is\./)
  assert.ok(step5.indexOf('for anything private') < step5.indexOf('Otherwise push.'), 'the read comes before the push')
})
test('feedback stays open until its reply is posted, so a revision that was not pushed is taken up again', () => {
  assert.match(SKILL, /\| Open PR with feedback not yet answered on the PR, including feedback a revision worked on but didn't push \| \*\*Iterate\*\*/)
  const step1 = SKILL.split('\n').find(l => l.startsWith('1. **Read the threads, by markers only.**'))
  assert.match(step1, /Feedback is answered once develop's reply to it is posted, so a revision that wasn't pushed answered nothing, and its feedback is collected again\./)
  assert.match(step1, /If it is, answer reply and name the commit that fixes it, instead of disputing the finding\./)
  const step5 = SKILL.split('\n').find(l => l.startsWith('5. Publish the revision without asking.'))
  assert.match(step5, /If the push is rejected, stop and report why\. Whenever the revision stops here, post nothing/)
  assert.ok(step5.indexOf('If the push is rejected') < step5.indexOf('post each reply'))
  assert.doesNotMatch(SKILL, /Finish publishing|Revision <n> not pushed/)
})
test('a revision starts from the branch as it is on GitHub', () => {
  const step1 = SKILL.split('\n').find(l => l.startsWith('1. **Read the threads, by markers only.**'))
  assert.match(step1, /Run `git fetch origin <branch>` and `git merge origin\/<branch>`/)
  assert.match(step1, /on a conflict, run `git merge --abort`, stop and report it/)
})
test('running develop again on an open PR follows the table, where a pause or a changed design comes before the feedback', () => {
  assert.match(SKILL, /The table below decides: a changed design and a paused question each come before the feedback\./)
  const at = s => { const i = SKILL.indexOf(s); assert.notEqual(i, -1, s); return i }
  assert.ok(at('| The design changed since the last plan |') < at('| Open PR with feedback not yet answered'))
  assert.ok(at('| Open PR whose last revision paused') < at('| Open PR with feedback not yet answered'))
})
test('design, develop and review without an argument pick up from context and carry on', () => {
  for (const [name, text] of [['design', DESIGN], ['develop', SKILL], ['review', read('skills/review/SKILL.md')]]) {
    assert.match(text, /in one line and carry on without waiting for a confirmation\. Ask only when/, name)
  }
  for (const text of [DESIGN, SKILL]) {
    assert.doesNotMatch(text, /wait for the user to confirm before doing anything else/)
    assert.match(text, /take the one this conversation was most recently working on or discussing/)
    assert.match(text, /take the resumed thread's started todo when there is exactly one/)
  }
  const review = read('skills/review/SKILL.md')
  assert.match(review, /take the one this conversation most recently reviewed or discussed\. Otherwise take the PR of the todo/)
  assert.match(review, /Running review again on the same PR means the author has answered and it is ready for another round/)
})

const WORKER = read('agents/worker.md')
test('the worker never changes GitHub or a remote and returns what it produces', () => {
  assert.match(WORKER, /Never change anything on GitHub or any other remote: no push, and no opening, editing, commenting on or closing anything\./)
  assert.match(WORKER, /What you produce, you return; publishing it is someone else's job\./)
})
test('develop launches with paths and hashes, never document texts', () => {
  for (const s of ['.dev-work/design.md', '.dev-work/pr-template.md', '.dev-work/previous-plan.md', '.dev-work/decision.md', '.dev-work/pr-body.md',
    'git hash-object', 'gh pr view', '`robustness`', 'replan-decision.md', 'Staging the files']) assert.ok(SKILL.includes(s), s)
  assert.doesNotMatch(SKILL, /the design artifact's text|`inputs`: for each staged input|the template's text|its text, verbatim, not a path|plan, tasks, rulings, backlog, rerouted, open_findings, decision/)
  assert.match(SKILL, /never (by )?(a )?link/i)
})
test('develop stops on a design without exactly one valid Robustness line', () => {
  assert.ok(SKILL.includes("grep -xE 'Robustness: (prototype|personal|production)'")); assert.match(SKILL, /does not pick a level/)
})
test('the README describes the launch as paths', () => {
  assert.doesNotMatch(README, /with the design's text|get the design's text/); assert.ok(README.includes('.dev-work/design.md')); assert.doesNotMatch(README, /Raised and declined/)
})
test('a resume keeps the re-plan head and the launch forms', () => {
  assert.ok(SKILL.includes('Replan head'))
  assert.match(SKILL, /never a fresh `git rev-parse HEAD`/)
  assert.doesNotMatch(SKILL, /a paused revision.s are not logged|holds them again/)
  for (const form of [/files: \{ design, pr_template, previous_plan, decision\? \}, robustness, base/, /files: \{ design, pr_body \}, robustness, base/]) assert.match(SKILL, form)
})
test("a paused revision's backlog is logged when it pauses", () => {
  assert.match(SKILL, /A paused revision's result has them too, including the findings still open when it paused: add them when the revision pauses, so the log holds them while the question is open, and don't add them again after the re-run\./)
})
test('the resume passes the re-plan arguments saved at launch, and planned-design.md is written after staging', () => {
  assert.match(SKILL, /replan-args\.json/)
  assert.match(SKILL, /Once \*\*Staging the files\*\* has succeeded and just before launching, remove the loop folder's `implementation-plan\.md` and copy the design to the loop folder as `planned-design\.md`/)
})

test('a re-plan removes the loop folder plan only after staging succeeds, and can fall back to a saved copy', () => {
  const step2 = SKILL.split('\n').find(l => l.startsWith('2. Before anything else touches'))
  assert.doesNotMatch(step2, /then remove the loop folder's `implementation-plan\.md`/)
  assert.match(step2, /otherwise the highest `implementation-plan-<n>\.md`/)
  assert.match(SKILL, /just before launching, remove the loop folder's `implementation-plan\.md`/)
})

test('develop records no declined findings and passes no run tag', () => {
  for (const [name, text] of [['SKILL', SKILL], ['README', README]]) assert.doesNotMatch(text, /declined_raised|run_tag|Run tag|earlier_run|Raised and declined|Declined: </, name)
  assert.ok(SKILL.includes("the workflow's `backlog` items only"))
})
test("develop's three launch forms pass exactly the design's arguments", () => {
  assert.match(SKILL, /- `files`: `\{ design, pr_template \}`, each `\{ path, hash \}`\.\n- `robustness`: [^\n]*\n- `base`: /)
  assert.ok(SKILL.includes('{ files: { design, pr_template, previous_plan, decision? }, robustness, base: <the commit on the log\'s Base line>, replan: { source, tasks, rulings, backlog, rerouted, open_findings, head } }'))
  assert.ok(SKILL.includes('{ files: { design, pr_body }, robustness, base, feedback: '))
})

test("a re-plan's decision grep takes an entry with quotes and shell characters as written", () => {
  const block = SKILL.match(/```\n( *grep -xF [\s\S]*?)\n *```/)?.[1].replace(/^ {3}/gm, '')
  assert.ok(block, 'no grep block')
  const entry = "- 2026-12-30, the user's decision: keep \"$HOME\" and `id`?: yes \\ no"
  const dir = mkdtempSync(join(tmpdir(), 'replan-'))
  try {
    writeFileSync(join(dir, 'design.md'), `## Decision log\n${entry}\n- another entry\n`)
    const run = e => execFileSync('bash', ['-c', block.replaceAll('<loop folder>', dir).replace('<entry>', () => e)])
    run(entry)
    assert.equal(readFileSync(join(dir, 'replan-decision.md'), 'utf8'), `${entry}\n`)
    assert.throws(() => run('- not in the design'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('develop creates .dev-work before writing into it', () => {
  const staging = SKILL.slice(SKILL.indexOf('## Staging the files'), SKILL.indexOf('## 3. Launch'))
  assert.ok(staging.indexOf('mkdir -p .dev-work/inputs') > -1 && staging.indexOf('mkdir -p .dev-work/inputs') < staging.indexOf('cp <loop folder>'))
  const step3 = SKILL.split('\n').find(l => l.startsWith('3. If an item would change'))
  assert.ok(step3.indexOf('mkdir -p .dev-work') > -1 && step3.indexOf('mkdir -p .dev-work') < step3.indexOf('copy the design to the worktree'))
})
test('README describes the draft and both session saves', () => {
  assert.doesNotMatch(README, /then what's still open|with what's still open/)
  assert.match(README, /`design-draft\.md`/)
  assert.match(README, /saved when you approve the design, and again when `\/dev-work:develop` closes the todo/)
})
test('design is a thinking partner, with its examples', () => {
  assert.match(DESIGN, /You're the user's thinking partner/)
  assert.equal(DESIGN.match(/\*\*Right:\*\*/g)?.length, 3)
  assert.match(DESIGN, /\*\*Big:\*\* deleting a note removes it for good/)
  assert.match(DESIGN, /\*\*Small:\*\* two notes can have the same title/)
})
test('design has no interview or playback left', () => {
  assert.doesNotMatch(DESIGN, /still open line|\*\*still open|play it back|playback|ground to cover|get them describing|lay out the approaches|wrongly (passes|fails)|often beats a question/i)
})
test('design says where to start for each state of the folder', () => {
  assert.match(DESIGN, /Files other than these two don't matter/)
  assert.match(DESIGN, /\*\*Only `design-draft\.md`:\*\* pick up from it/)
  assert.match(DESIGN, /\*\*Both:\*\* .*hasn't approved it.*builder check.*approval/)
  assert.match(DESIGN, /\*\*Only `design\.md`:\*\* .*with no draft.*`## Decision log`/)
  assert.match(DESIGN, /\*\*Neither:\*\* a new design/)
  assert.match(DESIGN, /delete the draft once the user approves the design/)
})
test('the user ends each topic and asks for the design', () => {
  assert.match(DESIGN, /The user decides when you're done with a topic/)
  assert.match(DESIGN, /Write the design only when they say to/)
  assert.match(DESIGN, /Show the list itself only when you first lay out the topics and when they ask/)
})
test('the builder check is not done while its questions are unanswered', () => {
  assert.match(DESIGN, /check is done once `design\.md` holds .*their answers to .*questions.*runs the check again/)
})
test('develop saves the session when it closes a todo, and at no other time', () => {
  assert.equal(SKILL.match(/save the thread's session/gi)?.length, 1)
  const close = SKILL.split('\n').find(l => l.startsWith('**Close**'))
  assert.match(close, /retired or parked, save the thread's session with the ai-workspace threads skill, without asking/)
  assert.match(close, /keep what that save recorded and add to it/)
})
test('develop does not build a design that still has its draft', () => {
  const task = SKILL.split('\n').find(l => l.startsWith('- **Task:**'))
  assert.match(task, /`design-draft\.md`.*hasn't approved.*stop.*`\/dev-work:design`/)
})
test('design deletes the draft among the steps taken at approval', () => {
  const after = DESIGN.split('\n## After\n')[1].split('\n## ')[0]
  assert.match(after, /Delete `design-draft\.md`/)
})
test('moving on from a topic leaves what the user has not answered on the list', () => {
  const step = DESIGN.split('\n').find(l => l.startsWith('When the user moves on from a topic'))
  assert.match(step, /take off the list only what they've answered/)
  assert.doesNotMatch(step, /take it off the list/)
})
test('revising a finished design writes no draft at any later step', () => {
  const draft = DESIGN.split('\n## The draft\n')[1].split('\n## ')[0]
  assert.match(draft, /except when revising a finished design: then there is no draft, so skip every step, here or later, that writes in one/)
})
