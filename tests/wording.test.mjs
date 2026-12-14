import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const SKILL = read('skills/develop/SKILL.md'), README = read('README.md')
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
test('the plugin version is 0.6.0', () => { assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, '0.6.0') })

const WORKER = read('agents/worker.md')
test('the worker never changes GitHub or a remote and returns what it produces', () => {
  assert.match(WORKER, /Never change anything on GitHub or any other remote: no push, and no opening, editing, commenting on or closing anything\./)
  assert.match(WORKER, /What you produce, you return; publishing it is someone else's job\./)
})
test('a re-plan launch hands back the declined raised findings', () => {
  assert.match(SKILL, /replan: \{[^}]*open_findings, declined_raised, decision, head \}/)
  assert.match(SKILL, /`open_findings` and `declined_raised` from `run-result\.json`/)
})
