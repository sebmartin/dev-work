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
