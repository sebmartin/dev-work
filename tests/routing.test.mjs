// Checks the finding-routing block that workflows/review-wf.js and workflows/execute.js each carry: the two copies
// are identical, every cell of the routing tables is right, and robustnessOf reads only a line of its own.
// Run with: node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const REVIEW_WF = readFileSync(new URL('../workflows/review-wf.js', import.meta.url), 'utf8')
const EXECUTE = readFileSync(new URL('../workflows/execute.js', import.meta.url), 'utf8')

const BLOCK_RE = /\/\/ ---- shared routing: begin ----\n([\s\S]*?)\/\/ ---- shared routing: end ----/
const blockOf = text => (text.match(BLOCK_RE) || [])[1] || null

const load = text => vm.runInNewContext(`${blockOf(text)}\n;({ KIND_VALUES, SEVERITY_VALUES, LIKELIHOOD_VALUES, ROBUSTNESS_LEVELS, DISPOSITION_VALUES, route, robustnessOf, ROUTES, FINDING_GUIDE, TEST_WEAKENING })`)

test('the routing block is identical in both workflows', () => {
  assert.ok(blockOf(REVIEW_WF)); assert.equal(blockOf(REVIEW_WF), blockOf(EXECUTE))
})

test('the value lists hold the names, values and order the design gives', () => {
  const { KIND_VALUES, SEVERITY_VALUES, LIKELIHOOD_VALUES, ROBUSTNESS_LEVELS, DISPOSITION_VALUES } = load(REVIEW_WF)
  assert.deepEqual([...KIND_VALUES], ['defect', 'completeness', 'robustness', 'maintainability'])
  assert.deepEqual([...SEVERITY_VALUES], ['high', 'medium', 'low'])
  assert.deepEqual([...LIKELIHOOD_VALUES], ['likely', 'plausible', 'remote'])
  assert.deepEqual([...ROBUSTNESS_LEVELS], ['prototype', 'personal', 'production'])
  assert.deepEqual([...DISPOSITION_VALUES], ['blocked', 'raised', 'polish', 'backlog', 'drop'])
})

const TABLE = {
  personal:   { high: ['blocked', 'blocked', 'raised'], medium: ['blocked', 'blocked', 'backlog'], low: ['raised', 'backlog', 'drop'] },
  production: { high: ['blocked', 'blocked', 'raised'], medium: ['blocked', 'blocked', 'raised'],  low: ['raised', 'backlog', 'drop'] },
  prototype:  { high: ['blocked', 'blocked', 'raised'], medium: ['blocked', 'raised', 'drop'],     low: ['drop', 'drop', 'drop'] },
}

test('every cell of the three tables routes as the design says', () => {
  const { route } = load(REVIEW_WF)
  for (const [level, rows] of Object.entries(TABLE)) for (const [sev, cells] of Object.entries(rows))
    ['likely', 'plausible', 'remote'].forEach((lik, i) => assert.equal(route(sev, lik, level), cells[i], `${level} ${sev} ${lik}`))
})

test('an unknown severity or likelihood is blocked, and an unknown level is production', () => {
  const { route } = load(REVIEW_WF)
  assert.equal(route('critical', 'likely', 'personal'), 'blocked'); assert.equal(route('low', 'often', 'personal'), 'blocked')
  assert.equal(route(undefined, undefined, 'production'), 'blocked'); assert.equal(route('medium', 'remote', 'enterprise'), 'raised')
})

test('robustnessOf reads only a line of its own', () => {
  const { robustnessOf } = load(REVIEW_WF)
  assert.equal(robustnessOf('# D\n\nRobustness: personal\n'), 'personal')
  assert.equal(robustnessOf('Robustness:prototype'), 'prototype')
  assert.equal(robustnessOf('A fixed line, `Robustness: prototype | personal | production`.'), 'production')
  assert.equal(robustnessOf('It writes `Robustness: <level>`\nrobustness: prototype\n'), 'production')
  assert.equal(robustnessOf(''), 'production'); assert.equal(robustnessOf(undefined), 'production')
  assert.equal(robustnessOf('Robustness: prototype\nRobustness: personal'), 'prototype')
})

test('the shared prompt paragraphs say what the design fixes', () => {
  const { FINDING_GUIDE, TEST_WEAKENING } = load(REVIEW_WF)
  assert.match(TEST_WEAKENING, /^Test weakening\. A change that weakens an existing test is a blocking finding unless/)
  assert.match(FINDING_GUIDE, /never a fix/)
  for (const w of ['high', 'medium', 'low', 'likely', 'plausible', 'remote']) assert.match(FINDING_GUIDE, new RegExp(`\\b${w}\\b`))
})
