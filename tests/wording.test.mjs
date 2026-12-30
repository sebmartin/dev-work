import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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
test('the plugin version is 0.7.0', () => { assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, '0.7.0') })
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
