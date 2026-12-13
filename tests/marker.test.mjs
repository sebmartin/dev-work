// Checks the marker reader that workflows/review-wf.js carries in its delimited block, against the shared case table.
// Run with: node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { MARKER_CASES } from './marker-cases.mjs'

const REVIEW_WF = readFileSync(new URL('../workflows/review-wf.js', import.meta.url), 'utf8')
const BLOCK_RE = /\/\/ ---- marker: begin ----\n([\s\S]*?)\/\/ ---- marker: end ----/
// The block runs in another realm, so its arrays are copied before they are compared.
const pairs = m => (m ? JSON.parse(JSON.stringify([...m.fields])) : [])
const blockOf = text => (text.match(BLOCK_RE) || [])[1] || null
const { readMark, field } = blockOf(REVIEW_WF) ? vm.runInNewContext(`${blockOf(REVIEW_WF)}\n;({ readMark, field })`) : {}

test('the marker block exists and stands on its own', () => { assert.ok(blockOf(REVIEW_WF)) })
test('readMark reads every row of the case table', () => {
  for (const c of MARKER_CASES) {
    const m = readMark(c.body)
    assert.equal(m ? m.name : null, c.kind, c.name)
    assert.deepEqual(pairs(m), c.fields, c.name)
    if (c.mark) assert.deepEqual(pairs(readMark(c.mark)), c.fields, `${c.name}: the extracted text reads the same`)
  }
})
test('field reads a value in any position and never an inherited property', () => {
  assert.equal(field('<!-- dev-work:develop status=s revision=7 -->', 'revision'), '7')
  assert.equal(field('<!-- dev-work:develop revision = 7 -->', 'revision'), null)
  assert.equal(field('<!-- dev-work:develop revision=1 revision=2 -->', 'revision'), '1')
  assert.equal(field('<!-- dev-work:develop -->', 'toString'), null)
  assert.equal(field('<!-- dev-work:develop constructor=x -->', 'constructor'), 'x')
  for (const v of [null, undefined, 42, {}]) assert.equal(readMark(v), null)
})
test('no other marker pattern is left in review-wf.js', () => {
  assert.doesNotMatch(REVIEW_WF, /REVIEW_RE|DEVELOP_RE|FULL_MARK_RE|\[\^>\]\*-->|dev-work:review \[\^>\]/)
  // any regex literal, RegExp or string search that names a marker is a second reader
  const SECOND_READER = /(?<![\w)\]'"`<>\/*])\/(?![\/*])(?:[^\/\n\\]|\\.)*dev-work:(?:[^\/\n\\]|\\.)*\/[dgimsuvy]*(?=[.,;)\s])|RegExp\([^)\n]*dev-work:|\.(?:includes|startsWith|indexOf|match)\([^)\n]*dev-work:/
  assert.doesNotMatch(REVIEW_WF, SECOND_READER)
  for (const s of ['m => /dev-work:develop/.test(m)', 'x.match(/<!-- dev-work:review/)', "new RegExp('dev-work:review')", "s.includes('dev-work:develop')"]) assert.match(s, SECOND_READER, s)
})
