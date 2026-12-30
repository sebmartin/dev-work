import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const SKILL = read('skills/develop/SKILL.md'), README = read('README.md')
test('develop logs declines in one place, by key, from every saved result', () => {
  assert.equal((SKILL.match(/skipping any entry whose `<key>` is already in the log/g) || []).length, 1)
  assert.match(SKILL, /for every result saved, whatever its status/)
  assert.doesNotMatch(SKILL, /only from a result whose status is `done`|skipping the `earlier_run: true` entries|are not logged|never from a paused or failed/i)
  assert.match(SKILL, /- `run_tag`: the launch time in UTC/)
  assert.match(SKILL, /`run_tag` being the log's `Run tag` line, never a new one/)
  assert.match(SKILL, /Declined: <key>: <text> \(<reason>\)/)
})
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
test('the plugin version is 0.7.0', () => { assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, '0.7.0') })

const WORKER = read('agents/worker.md')
test('the worker never changes GitHub or a remote and returns what it produces', () => {
  assert.match(WORKER, /Never change anything on GitHub or any other remote: no push, and no opening, editing, commenting on or closing anything\./)
  assert.match(WORKER, /What you produce, you return; publishing it is someone else's job\./)
})
test('a re-plan launch hands back the declined raised findings', () => {
  assert.match(SKILL, /replan: \{[^}]*open_findings, declined_raised, head \}/)
  assert.match(SKILL, /`open_findings` and `declined_raised` from `run-result\.json`/)
})

test('develop launches with paths and hashes, never document texts', () => {
  for (const s of ['.dev-work/design.md', '.dev-work/pr-template.md', '.dev-work/previous-plan.md', '.dev-work/decision.md', '.dev-work/pr-body.md',
    'git hash-object', 'gh pr view', '`robustness`', 'declined_raised', 'replan-decision.md', 'Staging the files']) assert.ok(SKILL.includes(s), s)
  assert.doesNotMatch(SKILL, /the design artifact's text|`inputs`: for each staged input|the template's text|its text, verbatim, not a path|plan, tasks, rulings, backlog, rerouted, open_findings, decision/)
  assert.match(SKILL, /never (by )?(a )?link/i)
})
test('develop stops on a design without exactly one valid Robustness line', () => {
  assert.ok(SKILL.includes("grep -xE 'Robustness: (prototype|personal|production)'")); assert.match(SKILL, /does not pick a level/)
})
test('develop logs declined raised findings under Not fixed in this PR', () => { assert.ok(SKILL.includes('- [ ] Declined: <key>: <text> (<reason>)')) })
test('the README describes the launch as paths', () => {
  assert.doesNotMatch(README, /with the design's text|get the design's text/); assert.ok(README.includes('.dev-work/design.md')); assert.match(README, /Raised and declined/)
})
test('a resume keeps the re-plan head and a paused revision keeps its declines for the log', () => {
  assert.ok(SKILL.includes('Replan head'))
  assert.match(SKILL, /never a fresh `git rev-parse HEAD`/)
  assert.doesNotMatch(SKILL, /a paused revision.s are not logged|holds them again/)
  for (const form of [/files: \{ design, pr_template, previous_plan, decision\? \}, robustness, run_tag/, /files: \{ design, pr_body \}, robustness, run_tag/]) assert.match(SKILL, form)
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
