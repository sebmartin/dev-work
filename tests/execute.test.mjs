// Runs workflows/execute.js with stand-in agents, so its control flow, its prompts and its result can be
// checked without starting a model. Run with: node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SCRIPT = readFileSync(new URL('../workflows/execute.js', import.meta.url), 'utf8')
  .replace(/^export const meta/m, 'const meta')

const sha = c => c.repeat(40)
const BASE = sha('e')

// What each agent returns, by label, unless a test overrides it. Every re-review closes what it was given,
// with evidence; every review is clean except where a test says otherwise.
const defaultsReview = () => ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Approved', findings: [], polish: [], pr_notes: [] })
// A finding as a reviewer reports it: a failure with kind, severity, likelihood and a case, never a fix.
const F = over => ({ id: 'T1-1', kind: 'defect', severity: 'high', likelihood: 'likely', text: 'x.js:1 breaks', case: 'empty input', ...over })
const defaults = {
  plan: () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: ['an assumption'], follow_ups: ['a follow-up'],
    tasks: [{ n: 1, title: 'one', text: 'TASK ONE' }, { n: 2, title: 'two', text: 'TASK TWO' }] }),
  'pre-flight': () => ({ scan: ['row'], task_models: [{ task: 1, model: 'sonnet' }, { task: 2, model: 'haiku' }], rulings: ['Ruling: PREFLIGHT-RULING; why: w; cost if wrong: c'] }),
  implement: (p, label) => ({ status: 'DONE', head_sha: label === 'implement-1' ? sha('a') : sha('b'), summary: 'ok', report: `REPORT-OF-${label}`, red: `RED-OF-${label}` }),
  review: () => defaultsReview(),
  verify: () => ({ gaps: [] }),
  fix: p => ({ status: 'DONE', head_sha: sha('c'), summary: 'fixed', report: 'FIX-REPORT', red: 'not applicable: fix', items: [...p.matchAll(/^- (PR[\w-]+)/gm)].map(m => ({ id: m[1], answer: 'change', reason: 'fixed' })) }),
  're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: 'x.js:1' })), new_findings: [], out_of_scope: [] }),
  'final-review': () => ({ summary: 'FINAL-SUMMARY', ready: 'Yes', findings: [], polish: [], pr_notes: [] }),
  'write-up': () => ({ title: 'PR-TITLE', body: 'PR-BODY' }),
  'round-1-write-up': p => ({ replies: [...p.matchAll(/^- (PR[\w-]+): /gm)].map(m => ({ id: m[1], reply: 'done' })), pr_body: '' }),
  'round-2-write-up': p => ({ replies: [...p.matchAll(/^- (PR[\w-]+): /gm)].map(m => ({ id: m[1], reply: 'done' })), pr_body: '' }),
}
const kind = label =>
  label.startsWith('implement-') ? 'implement'
    : /^review-\d/.test(label) ? 'review'
      : label.startsWith('verify-') ? 'verify'
        : /-re-review(-|$)/.test(label) ? 're-review'
          : /-fix(-|$)/.test(label) || /-raised$/.test(label) ? 'fix'
            : label

async function run(args, overrides = {}) {
  const calls = []
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, prompt, opts })
    const respond = overrides[opts.label] || overrides[kind(opts.label)] || defaults[opts.label] || defaults[kind(opts.label)]
    if (!respond) throw new Error(`no stand-in for agent ${opts.label}`)
    return respond(prompt, opts.label, calls)
  }
  const context = vm.createContext({ args, agent, phase: () => {}, log: () => {} })
  const result = await vm.runInContext(`(async () => {\n${SCRIPT}\n})()`, context)
  // The result comes from another realm; a JSON round trip makes it plain data for the assertions.
  return { result: JSON.parse(JSON.stringify(result)), calls, prompt: label => (calls.find(c => c.label === label) || {}).prompt }
}

const start = { design: 'THE-DESIGN', inputs: [{ name: 'cases.json', description: 'test cases' }], pr_template: 'THE-TEMPLATE', base: BASE }

test('a start runs every stage to done and returns what develop reads', async () => {
  const { result, calls } = await run(start)
  assert.equal(result.status, 'done')
  for (const key of ['final_head', 'plan', 'pr_title', 'pr_body', 'follow_ups', 'rulings', 'backlog', 'dropped', 'rerouted', 'pr_notes', 'open_findings', 'tasks', 'report']) assert.ok(key in result, `result has ${key}`)
  assert.equal(result.pr_title, 'PR-TITLE')
  assert.deepEqual(calls.map(c => c.label), ['plan', 'pre-flight', 'implement-1', 'review-1', 'implement-2', 'review-2', 'final-review', 'write-up'])
})

test('every agent runs as a dev-work worker', async () => {
  const { calls } = await run(start)
  for (const c of calls) assert.equal(c.opts.agentType, 'dev-work:worker', c.label)
})

test('prompts carry the rulings, the staged inputs, and the implementer report and failing run', async () => {
  const { prompt } = await run(start)
  assert.match(prompt('implement-2'), /PREFLIGHT-RULING/)
  assert.match(prompt('implement-1'), /\.dev-work\/inputs\/cases\.json/)
  assert.match(prompt('review-1'), /REPORT-OF-implement-1/)
  assert.match(prompt('review-1'), /RED-OF-implement-1/)
  assert.match(prompt('write-up'), /THE-TEMPLATE/)
})

test('the planner writes the plan to .dev-work/implementation-plan.md', async () => {
  const { prompt } = await run(start)
  assert.match(prompt('plan'), /\.dev-work\/implementation-plan\.md/)
})

test('a failed run returns the plan, each task\'s outcome, the rulings and the findings', async () => {
  const { result } = await run(start, { 'review-2': () => null })
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, 'review 2')
  assert.equal(result.head, sha('b'))
  assert.match(result.plan, /TASK TWO/)
  assert.deepEqual(result.tasks.map(t => [t.task, t.state]), [[1, 'done'], [2, 'in progress']])
  assert.equal(result.tasks[1].commits, `${sha('a').slice(0, 7)}..${sha('b').slice(0, 7)}`)
  assert.match(result.rulings.join('\n'), /PREFLIGHT-RULING/)
  for (const key of ['backlog', 'dropped', 'rerouted', 'pr_notes', 'open_findings']) assert.ok(Array.isArray(result[key]), key)
  for (const key of ['deferred', 'declined', 'verdicts']) assert.ok(!(key in result), key)
})

test('an agent that throws ends the run with a failed result that keeps its state', async () => {
  const { result } = await run(start, { 'implement-2': () => { throw new Error('usage limit reached') } })
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, 'implement-2')
  assert.match(result.error, /usage limit reached/)
  assert.deepEqual(result.tasks.map(t => t.state), ['done', 'in progress'])
})

const oneFinding = { 'review-1': () => ({ spec_verdict: 'fail', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ text: 'broken', case: 'users lose drafts' })], polish: [], pr_notes: [] }) }

test('a fix round sees each finding with its disposition and case', async () => {
  const { prompt } = await run(start, oneFinding)
  assert.match(prompt('task-1-fix-r1'), /- T1-1 \(blocked · defect · high, likely\): broken Case: users lose drafts/)
  assert.match(prompt('task-1-fix-r1'), /can't be fixed without changing the design/)
})

test('a review finding gets a fix round and a re-review', async () => {
  const { calls, result } = await run(start, oneFinding)
  const labels = calls.map(c => c.label)
  assert.ok(labels.includes('task-1-fix-r1') && labels.includes('task-1-re-review-r1'))
  assert.equal(result.tasks[0].rounds, 1)
})

test('a finding marked addressed without evidence stays open', async () => {
  const noEvidence = { 're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: '' })), new_findings: [], out_of_scope: [] }),
    'task-1-case': () => ({ items: [] }), 'task-1-arbiter': () => ({ items: [] }) }
  const { calls } = await run(start, { ...oneFinding, ...noEvidence })
  const labels = calls.map(c => c.label)
  assert.ok(labels.includes('task-1-fix-r2'), 'a second fix round runs')
  assert.ok(labels.includes('task-1-case'), 'the builder states its case after the cap')
})

const asking = { question: 'Keep the old flag?', reason: 'expensive to reverse', why: 'w', if_guessed: 'users lose settings', options: ['keep', 'drop'], recommendation: 'keep' }
// Stand-ins that hold the finding: the builder doesn't dispute it and the arbiter has nothing to accept.
const held1 = label => ({ [`${label}-case`]: () => ({ items: [{ id: 'T1-1', dispute: false, severity: '', likelihood: '', reason: 'ran out of rounds' }] }), [`${label}-arbiter`]: () => ({ items: [] }) })
const blocked = (p, label) => ({ status: 'BLOCKED', head_sha: sha('b'), summary: 'stuck', report: 'stuck', red: 'not applicable: blocked' })

test('a ruler question at a task pauses the run and keeps everything done so far', async () => {
  const { result, calls } = await run(start, { 'implement-2': blocked,
    'rule-2-a1': () => ({ answer: '', escalate: false, rulings: ['Ruling: R2; why: w; cost if wrong: c'], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.question, asking)
  assert.equal(result.at, 'task 2')
  assert.equal(result.head, sha('b'))
  assert.deepEqual(result.tasks.map(t => t.state), ['done', 'in progress'])
  assert.match(result.rulings.join('\n'), /PREFLIGHT-RULING[\s\S]*R2/)
  assert.ok(!calls.some(c => ['final-review', 'write-up'].includes(c.label)))
})

test('the ruler asking at pre-flight pauses before any task is built', async () => {
  const { result, calls } = await run(start, { 'pre-flight': () => ({ scan: [], task_models: [], rulings: [], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.equal(result.at, 'pre-flight')
  assert.deepEqual(result.tasks.map(t => t.state), ['not started', 'not started'])
  assert.ok(!calls.some(c => c.label.startsWith('implement-')))
})

test('the ruler offers a question instead of a stop', async () => {
  const { calls, prompt } = await run(start)
  const schema = calls.find(c => c.label === 'pre-flight').opts.schema
  assert.ok('question' in schema.properties && !('stop' in schema.properties))
  assert.match(prompt('pre-flight'), /expensive to reverse/)
  assert.match(prompt('pre-flight'), /scope creep/)
})

test('an implementer still blocked after three dispatches produces a question', async () => {
  const again = () => ({ answer: 'try again', escalate: false, rulings: [] })
  const { result, calls } = await run(start, { implement: blocked, 'rule-1-a1': again, 'rule-1-a2': again, 'ask-1': () => ({ rulings: [], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.question, asking)
  assert.ok(calls.some(c => c.label === 'ask-1'))
})

test('an implementer still blocked with no question from the ruler still pauses', async () => {
  const again = () => ({ answer: 'try again', escalate: false, rulings: [] })
  const { result } = await run(start, { implement: blocked, 'rule-1-a1': again, 'rule-1-a2': again, 'ask-1': () => ({ rulings: [] }) })
  assert.equal(result.status, 'paused')
  assert.match(result.question.question, /Task 1/)
})

const fixDone = () => ({ status: 'DONE', head_sha: sha('c'), summary: 'fixed', report: 'FIX-REPORT', red: 'not applicable: fix' })
const round = items => ({ ...start, feedback: items, round: 2, pr: 'PR-DESC', head: sha('d') })
test('the round prompt asks for a change, a reasoned reply or a question, and a failing test before a blocked fix', async () => {
  const { prompt } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 'breaks on empty input' }]))
  const p = prompt('round-2-fix-r1')
  assert.doesNotMatch(p, /A reviewer left this feedback/); assert.match(p, /a change, a reply that changes nothing and gives the reason, or a question/)
  assert.match(p, /write a test that reproduces the failure before fixing/); assert.match(p, /can't make the test fail/)
})
test('a blocked item answered with a reply or a question leaves the fix loop without a re-review verdict', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), { 'round-2-fix-r1': () => ({ ...fixDone(), items: [{ id: 'PR2-1', answer: 'reply', reason: 'the test passes before any change' }] }) })
  assert.ok(!calls.some(c => c.label === 'round-2-re-review-r1')); assert.equal(result.outcome['PR2-1'], 'reply')
  assert.match(result.replies[0].reply, /answer=reply -->$/)
})
test('a blocked item answered with a change is re-reviewed and marked as a change', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]))
  assert.ok(calls.some(c => c.label === 'round-2-re-review-r1')); assert.equal(result.outcome['PR2-1'], 'change')
  assert.equal(result.pr_status, 'pending_review'); assert.match(result.replies[0].reply, /status=pending_review answer=change -->$/)
  assert.equal(result.report, '- Review round 2: ddddddd..ccccccc. Threads: 1 changed')
})
test('raised items are fixed or declined in round 1 and never re-reviewed', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'raised', text: 't' }]), { 'round-2-fix-r1': () => ({ ...fixDone(), items: [{ id: 'PR2-1', answer: 'reply', reason: 'declined: x' }] }) })
  assert.ok(!calls.some(c => /re-review/.test(c.label)))
})
test('a polish-only round makes one commit and leaves the PR ready_to_merge', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'rename', path: 'a.js', start_line: 3, line: 3, replacement: 'const total = 0' }]), {
    'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'clearer' }], head_sha: sha('f'), test_command: 'node --test' }),
    'round-2-polish-check': () => ({ commits: 1, diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-const n = 0\n+const total = 0\n', test_exit: 0, images: [{ id: 'PR2-1', text: 'const total = 0' }] }) })
  assert.equal(result.pr_status, 'ready_to_merge'); assert.ok(!calls.some(c => /fix-r|re-review/.test(c.label)))
  assert.equal(result.replies[0].reply, `Applied in ${sha('f').slice(0, 7)}.\n\n<!-- dev-work:develop round=2 status=ready_to_merge answer=change -->`)
  assert.equal(result.final_head, sha('f')); assert.equal(result.pr_body, ''); assert.ok(!calls.some(c => c.label === 'round-2-write-up'))
  assert.equal(result.report, `- Review round 2: ddddddd..fffffff. Threads: 1 changed\n- Polish: applied`)
})
test('a polish commit outside the accepted ranges sends the PR back for a normal round', async () => {
  const items = [{ id: 'PR2-1', disposition: 'polish', text: 'rename', path: 'a.js', start_line: 3, line: 3, replacement: 'const total = 0' }]
  const polish = { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 'node --test' }) }
  for (const check of [{ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -9 +9 @@\n-x\n+y\n', test_exit: 0 }, { commits: 2, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 0 },
    { commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 1 }, { commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+something else\n', test_exit: 0 },
    { commits: 1, diff: '--- a/b.js\n+++ b/b.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 0 }]) {
    const { result } = await run(round(items), { ...polish, 'round-2-polish-check': () => ({ images: [{ id: 'PR2-1', text: 'const total = 0' }], ...check }) }); assert.equal(result.pr_status, 'pending_review')
    assert.match(result.report, /- Polish: sent back for a normal round$/)
  }
})
test('polishInside rejects diffs the accepted suggestions do not cover and accepts the edges', async () => {
  const items = [{ id: 'PR2-1', disposition: 'polish', text: 'a', path: 'a.js', start_line: 3, line: 5, replacement: 'x\ny' }, { id: 'PR2-2', disposition: 'polish', text: 'b', path: 'a.js', start_line: 10, line: 10, replacement: 'z' }]
  const H = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n'
  const cases = [
    ['diff --git a/a.js b/b.js\nsimilarity index 100%\nrename from a.js\nrename to b.js\n', false, 'rename'],
    ['diff --git a/a.js b/a.js\nold mode 100644\nnew mode 100755\n', false, 'mode change'],
    ['diff --git a/a.js b/a.js\nBinary files a/a.js and b/a.js differ\n', false, 'binary'],
    ['', false, 'empty'],
    [H + '@@ -3 +3 @@\n-a\n+x\ndiff --git a/c.js b/c.js\nold mode 100644\nnew mode 100755\n', false, 'second block without hunk'],
    [H + '@@ -3 +3 @@\n-a\n+x\ndiff --git a/c.js b/c.js\n--- a/c.js\n+++ b/c.js\n@@ -1 +1 @@\n-a\n+x\n', false, 'second file not accepted'],
    [H + '@@ -3 +3 @@\n-a\n+x\n@@ -8 +8 @@\n-a\n+y\n', false, 'second hunk outside'],
    [H + '@@ -3,3 +3,2 @@\n-a\n-b\n-c\n+x\n+y\n', true, 'multi-line range'],
    [H + '@@ -3,3 +3,2 @@\n-a\n-b\n-c\n+x\n+y\n@@ -10 +9 @@\n-q\n+z\n', true, 'two suggestions, one file'],
    [H + '@@ -2,0 +3 @@\n+x\n', true, 'insertion just before the range'],
    [H + '@@ -5,0 +6 @@\n+x\n', true, 'insertion at the end of the range'],
    [H + '@@ -1,0 +2 @@\n+x\n', false, 'insertion too early'],
    [H + '@@ -6,0 +7 @@\n+x\n', false, 'insertion too late'],
    [H + '@@ -3,2 +2,0 @@\n-a\n-b\n', true, 'pure deletion inside'],
    [H + '@@ -3 +3 @@\n-a\n\\ No newline at end of file\n+x\n\\ No newline at end of file\n', true, 'no newline marker'],
  ]
  for (const [diff, ok, name] of cases) {
    const { result } = await run(round(items), { 'round-2-polish': () => ({ decisions: items.map(i => ({ id: i.id, accept: true, reason: 'ok' })), head_sha: sha('f'), test_command: 'node --test' }), 'round-2-polish-check': () => ({ commits: 1, diff, test_exit: 0, images: [{ id: 'PR2-1', text: 'x\ny' }, { id: 'PR2-2', text: 'z' }] }) })
    assert.equal(result.pr_status, ok ? 'ready_to_merge' : 'pending_review', name)
  }
})
test('a polish with no test command is sent back for a normal round', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'r', path: 'a.js', start_line: 3, line: 3, replacement: 'x' }]), { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: '' }), 'round-2-polish-check': () => ({ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+x\n', test_exit: 1, images: [{ id: 'PR2-1', text: 'x' }] }) })
  assert.match(calls.find(c => c.label === 'round-2-polish-check').prompt, /There is no test command/)
  assert.equal(result.pr_status, 'pending_review')
})
test('a polish commit whose content differs from the accepted replacement is sent back', async () => {
  const items = [{ id: 'PR2-1', disposition: 'polish', text: 'a', path: 'a.js', start_line: 3, line: 4, replacement: 'const total = 0\nreturn total' }]
  const polish = { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 'node --test' }) }
  const H = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n'
  const good = { commits: 1, test_exit: 0, diff: H + '@@ -3,2 +3,2 @@\n-a\n-b\n+const total = 0\n+return total\n', images: [{ id: 'PR2-1', text: 'const total = 0\nreturn total' }] }
  const bad = [
    { ...good, diff: H + '@@ -3,2 +2,0 @@\n-a\n-b\n', images: [{ id: 'PR2-1', text: '' }] }, // deletes both lines
    { ...good, diff: H + '@@ -3,2 +3 @@\n-a\n-b\n+const total = 0\n', images: [{ id: 'PR2-1', text: 'const total = 0' }] }, // only the first line
    { ...good, diff: H + '@@ -3,2 +3,4 @@\n-a\n-b\n+const total = 0\n+return total\n+const total = 0\n+return total\n', images: [{ id: 'PR2-1', text: 'const total = 0\nreturn total' }, { id: 'x', text: '' }].slice(0, 1).map(i => ({ ...i, text: 'const total = 0\nreturn total\nconst total = 0\nreturn total' })) }, // twice
    { ...good, images: [] }]
  assert.equal((await run(round(items), { ...polish, 'round-2-polish-check': () => good })).result.pr_status, 'ready_to_merge')
  for (const b of bad) assert.equal((await run(round(items), { ...polish, 'round-2-polish-check': () => b })).result.pr_status, 'pending_review')
  const { prompt } = await run(round(items), { ...polish, 'round-2-polish-check': () => good })
  assert.match(prompt('round-2-polish-check'), /git show f{40}:a\.js \| sed -n '3,4p'/)
})
test('polish runs before any fix commit, on the reviewed head', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-2', accept: false, reason: 'no' }], head_sha: sha('d'), test_command: '' }) })
  const labels = calls.map(c => c.label); assert.ok(labels.indexOf('round-2-polish') < labels.indexOf('round-2-fix-r1'))
})
test('a declined polish suggestion is answered with its reason and makes no commit check', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: false, reason: 'The name matches the API.' }], head_sha: sha('d'), test_command: '' }) })
  assert.ok(!calls.some(c => c.label === 'round-2-polish-check')); assert.match(result.replies[0].reply, /^The name matches the API\./)
  assert.equal(result.pr_status, 'ready_to_merge'); assert.equal(result.outcome['PR2-1'], 'reply')
})
test('a polish round with other items stays pending_review and replies to every item', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { 'round-2-polish': () => ({ decisions: [{ id: 'PR2-2', accept: false, reason: 'no' }], head_sha: sha('d'), test_command: '' }) })
  assert.equal(result.pr_status, 'pending_review'); assert.deepEqual(result.replies.map(r => r.id).sort(), ['PR2-1', 'PR2-2'])
  assert.match(result.replies.find(r => r.id === 'PR2-2').reply, /status=pending_review answer=reply -->$/)
})
test('a polish suggestion without start_line is checked as the single line it gives', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'p', path: 'a.js', line: 3, replacement: 'z' }]), {
    'round-2-polish': () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 't' }),
    'round-2-polish-check': () => ({ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+z\n', test_exit: 0, images: [{ id: 'PR2-1', text: 'z' }] }) })
  assert.equal(result.pr_status, 'ready_to_merge')
})
const round1 = { ...start, feedback: [{ id: 'PR1-1', disposition: 'blocked', text: 'rename x' }], round: 1, pr: 'THE-PR-TEXT', head: sha('f') }

test('the re-review asks for new findings as failures with kind, severity, likelihood and a case', async () => {
  const { prompt } = await run(start, oneFinding)
  assert.match(prompt('task-1-re-review-r1'), /It carries no fix, at any severity/)
  assert.doesNotMatch(prompt('task-1-re-review-r1'), /never Minor/)
})

test('a failed review round returns well-formed state', async () => {
  const { result } = await run(round1, { 'round-1-write-up': () => null })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.tasks, [])
})

test('a held finding in a review round pauses it with the round and its feedback', async () => {
  const { result, calls } = await run(round1, {
    're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...held1('round-1') })
  assert.equal(result.status, 'paused')
  assert.equal(result.round, 1)
  assert.deepEqual(result.feedback, round1.feedback)
  assert.equal(result.held[0].id, 'PR1-1')
  assert.ok(!calls.some(c => c.label === 'round-1-write-up'))
})

const replanArgs = { ...start, replan: { source: 'paused', plan: 'OLD-PLAN', tasks: [{ task: 1, title: 'one', state: 'done', commits: 'aaaaaaa..bbbbbbb' }],
  rulings: ['Ruling: OLD; why: w; cost if wrong: c'], backlog: ['OLD-BACKLOG'], open_findings: ['OLD-OPEN'], decision: 'THE-DECISION', head: sha('d') } }
const replanned = () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: [], follow_ups: [], tasks: [
  { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'still right', from: 1 },
  { n: 2, title: 'two', text: 'TASK TWO', disposition: 'revised', reason: 'flag changes' },
  { n: 3, title: 'three', text: 'TASK THREE', disposition: 'new', reason: 'the decision' },
  { n: 4, title: 'four', text: 'TASK FOUR', disposition: 'dropped', reason: 'no longer wanted' }] })

test('re-plan mode skips kept tasks and builds revised and new ones', async () => {
  const { result, calls, prompt } = await run(replanArgs, { plan: replanned })
  const labels = calls.map(c => c.label)
  assert.ok(labels.includes('implement-2') && labels.includes('implement-3'))
  assert.ok(!labels.includes('implement-1') && !labels.includes('implement-4'))
  assert.match(prompt('review-2'), new RegExp(`Base: ${sha('d')}`))
  assert.match(prompt('final-review'), new RegExp(`Base: ${BASE}`))
  assert.match(prompt('implement-2'), /being revised/)
  assert.deepEqual(result.replan_counts, { kept: 1, revised: 1, new: 1, dropped: 1 })
  assert.deepEqual(result.tasks.map(t => t.state), ['kept', 'done', 'done', 'dropped'])
  assert.equal(result.status, 'done')
})

test('the re-planner gets the old plan, the outcomes, the rulings, the decision and the findings', async () => {
  const { prompt, calls } = await run(replanArgs, { plan: replanned })
  for (const x of ['OLD-PLAN', 'aaaaaaa..bbbbbbb', 'Ruling: OLD', 'THE-DECISION', 'Backlog:\n- OLD-BACKLOG', 'Open when the run ended:\n- OLD-OPEN', 'turned out to be missing something', 'reused by default']) assert.ok(prompt('plan').includes(x), x)
  assert.doesNotMatch(prompt('plan'), /Deferred:|declined/)
  assert.ok(calls.find(c => c.label === 'plan').opts.schema.properties.tasks.items.required.includes('disposition'))
  assert.match(prompt('implement-2'), /Ruling: OLD/)
})

test('a ruling the pre-flight withdraws is not carried', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned,
    'pre-flight': () => ({ scan: [], task_models: [], rulings: [], withdrawn: ['Ruling: OLD; why: w; cost if wrong: c'] }) })
  assert.doesNotMatch(prompt('implement-2'), /Ruling: OLD/)
})

test('a withdrawn ruling is matched whole, not as a substring of other carried rulings', async () => {
  const args = { ...replanArgs, replan: { ...replanArgs.replan, rulings: ['Ruling: OLD; why: w; cost if wrong: c', 'Ruling: OLD; why: other; cost if wrong: c'] } }
  const { prompt } = await run(args, { plan: replanned,
    'pre-flight': () => ({ scan: [], task_models: [], rulings: [], withdrawn: ['Ruling: OLD', 'Before the re-plan: Ruling: OLD; why: w; cost if wrong: c'] }) })
  assert.match(prompt('implement-2'), /why: other/)
  assert.doesNotMatch(prompt('implement-2'), /why: w;/)
})

test('a re-plan after a failed re-plan still shows the planner the decision that caused it', async () => {
  const { prompt } = await run({ ...replanArgs, replan: { ...replanArgs.replan, source: 'failed' } }, { plan: replanned })
  assert.match(prompt('plan'), /THE-DECISION/)
  assert.match(prompt('plan'), /operational reason/)
})

test('a re-plan from the saved plan alone treats every task as unverified', async () => {
  const { prompt } = await run({ ...start, replan: { source: 'saved-plan', plan: 'OLD-PLAN', tasks: [], rulings: [], backlog: [], open_findings: [], decision: '', head: sha('d') } }, { plan: replanned })
  assert.match(prompt('plan'), /unverified/)
})

test('the planner and the write-up both call follow_ups deliberate scope cuts', async () => {
  const { prompt } = await run(start)
  assert.match(prompt('plan'), /goes in follow_ups, as a deliberate scope cut/); assert.doesNotMatch(prompt('plan'), /Follow-ups/)
  assert.match(prompt('write-up'), /Deliberate scope cuts:/)
})

test('findings open before a re-plan are carried by a paused run and never listed as open by a done one', async () => {
  const done = await run(replanArgs, { plan: replanned })
  assert.equal(done.result.status, 'done'); assert.deepEqual(done.result.open_findings, [])
  const paused = await run(replanArgs, { plan: replanned, 'pre-flight': () => ({ scan: [], task_models: [], rulings: [], question: asking }) })
  assert.equal(paused.result.status, 'paused'); assert.deepEqual(paused.result.open_findings, ['before the re-plan: OLD-OPEN'])
})

test('a re-plan that pauses before building still reports its kept and dropped tasks', async () => {
  const { result } = await run(replanArgs, { plan: replanned, 'pre-flight': () => ({ scan: [], task_models: [], rulings: [], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.tasks.map(t => t.state), ['kept', 'not started', 'not started', 'dropped'])
  assert.equal(result.tasks[0].reason, 'still right')
  assert.deepEqual(result.replan_counts, { kept: 1, revised: 1, new: 1, dropped: 1 })
})

test('a re-planned task with no disposition is built', async () => {
  const { calls, result } = await run(replanArgs)
  assert.ok(calls.some(c => c.label === 'implement-1') && calls.some(c => c.label === 'implement-2'))
  assert.deepEqual(result.replan_counts, { kept: 0, revised: 0, new: 2, dropped: 0 })
})

test('a re-plan without a valid head fails before planning', async () => {
  for (const head of [undefined, '', 'HEAD', sha('d').slice(0, 7)]) {
    const { result, calls } = await run({ ...replanArgs, replan: { ...replanArgs.replan, head } })
    assert.equal(calls.length, 0, String(head))
    assert.equal(result.status, 'failed')
    assert.equal(result.stage, 're-plan')
    assert.match(result.error, /head/)
    assert.equal(result.head, BASE)
    assert.deepEqual(result.tasks, [])
  }
})

const noEvidenceRe = { 're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: '' })), new_findings: [], out_of_scope: [] }) }

const stuck = { review: (p, l) => l === 'review-1' ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F()], polish: [], pr_notes: [] }) : defaultsReview(),
  're-review': () => ({ results: [{ id: 'T1-1', addressed: false, evidence: '' }], new_findings: [], out_of_scope: [] }) }
const dispute = (sev, lik, reason = 'BUILDER-WHY', label = 'task-1', id = 'T1-1') => ({ [`${label}-case`]: () => ({ items: [{ id, dispute: true, severity: sev, likelihood: lik, reason }] }) })
const verdict = (accept, reason, label = 'task-1', id = 'T1-1') => ({ [`${label}-arbiter`]: () => ({ items: [{ id, accept, reason }] }) })
test('a blocked finding open at the cap goes to the builder\'s case, then the arbiter, once', async () => {
  const { calls } = await run(start, { ...stuck, ...dispute('high', 'remote', 'needs a hand-edited file'), ...verdict(true, 'agreed') })
  assert.equal(calls.filter(c => c.label === 'task-1-case').length, 1); assert.equal(calls.filter(c => c.label === 'task-1-arbiter').length, 1)
  assert.match(calls.find(c => c.label === 'task-1-arbiter').prompt, /needs a hand-edited file/)
  assert.equal(calls.find(c => c.label === 'task-1-arbiter').opts.model, 'opus')
  assert.equal(calls.find(c => c.label === 'task-1-arbiter').opts.effort, 'high')
})
test('an accepted dispute re-routes the finding with both reasons and reaches the write-up', async () => {
  const { result, prompt } = await run(start, { ...stuck, ...dispute('high', 'remote'), ...verdict(true, 'ARBITER-WHY') })
  assert.equal(result.status, 'done'); assert.match(result.rerouted[0], /raised/); assert.match(prompt('write-up'), /BUILDER-WHY[\s\S]*ARBITER-WHY|ARBITER-WHY[\s\S]*BUILDER-WHY/)
  assert.match(result.rerouted[0], /T1 T1-1 \(high, likely → raised: high, remote\)/)
})
test('an accepted dispute that routes to the backlog is also recorded there', async () => {
  const { result } = await run({ ...start, design: 'Robustness: personal\n\nD' }, { ...stuck, ...dispute('medium', 'remote'), ...verdict(true, 'a') })
  assert.equal(result.status, 'done'); assert.equal(result.backlog.length, 1); assert.match(result.rerouted[0], /backlog/)
})
test('a held finding pauses the run with both sides\' arguments', async () => {
  const { result } = await run(start, { ...stuck, ...dispute('low', 'remote'), ...verdict(false, 'ARBITER-WHY') })
  assert.equal(result.status, 'paused'); assert.match(result.question.why, /BUILDER-WHY/); assert.match(result.question.why, /ARBITER-WHY/); assert.equal(result.held[0].id, 'T1-1')
  assert.equal(result.question.reason, 'expensive to reverse'); assert.equal(result.question.options.length, 3)
  assert.match(result.question.question, /still blocked after the fix rounds/); assert.match(result.open_findings.join('\n'), /T1 T1-1: .*open when the run paused/)
})
test('a finding the builder doesn\'t dispute, or the arbiter skips, is held', async () => {
  const { result } = await run(start, { ...stuck, ...held1('task-1') })
  assert.equal(result.status, 'paused')
  const b = await run(start, { ...stuck, ...dispute('high', 'remote'), 'task-1-arbiter': () => ({ items: [] }) })
  assert.equal(b.result.status, 'paused')
})
test('a dispute whose new values still route to blocked is held', async () => {
  const { result } = await run(start, { ...stuck, ...dispute('medium', 'plausible', 'r'), ...verdict(true, 'a') })
  assert.equal(result.status, 'paused')
})
test('a failed case agent fails the run', async () => {
  const { result } = await run(start, { ...stuck, 'task-1-case': () => null })
  assert.equal(result.status, 'failed')
})
test('the final review pauses on a held finding', async () => {
  const { result } = await run(start, { ...noEvidenceRe, 'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1', text: 'broken thing' })], polish: [], pr_notes: [] }),
    'final-case': () => ({ items: [{ id: 'F-1', dispute: true, severity: 'low', likelihood: 'remote', reason: 'BUILDER-WHY' }] }), 'final-arbiter': () => ({ items: [{ id: 'F-1', accept: false, reason: 'ARBITER-WHY' }] }) })
  assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'F-1'); assert.match(result.question.why, /ARBITER-WHY/)
  assert.match(result.open_findings.join('\n'), /final F-1: broken thing.*open when the run paused/)
})
test('a review round pauses on a held finding', async () => {
  const { result } = await run({ ...round1, round: 2, feedback: [{ id: 'PR2-1', text: 'rename x' }] }, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }),
    'round-2-case': () => ({ items: [{ id: 'PR2-1', dispute: false, severity: '', likelihood: '', reason: 'BUILDER-WHY' }] }), 'round-2-arbiter': () => ({ items: [] }) })
  assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'PR2-1'); assert.match(result.open_findings.join('\n'), /round 2 PR2-1: rename x.*open when the run paused/)
})
test('a review round re-routes an accepted dispute and writes it up', async () => {
  const { result } = await run(round1, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...dispute('high', 'remote', 'BUILDER-WHY', 'round-1', 'PR1-1'), ...verdict(true, 'a', 'round-1', 'PR1-1') })
  assert.equal(result.status, 'done'); assert.match(result.rerouted[0], /round 1 PR1-1/); assert.equal(result.outcome['PR1-1'], 'reply')
  assert.equal('held' in result, false)
})
test('no breaker, park, carry or surface remains', () => { assert.doesNotMatch(SCRIPT.split('\n').filter(l => !/RP\.(parked|surfaced)/.test(l)).join('\n'), /breaker|'park'|'carry'|'surface'|surfaced|parked/) })
test('parked, surfaced and carried are not in the result', async () => {
  const { result } = await run(start)
  for (const k of ['parked', 'surfaced', 'carried']) assert.ok(!(k in result), k)
})

const importantInTwo = { 'review-2': () => ({ spec_verdict: 'fail', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ id: 'T2-1', text: 'rejected code', case: 'users lose drafts' })], polish: [], pr_notes: [] }) }

test('a failed result shows the task in hand with its review and keeps its open findings', async () => {
  for (const fail of [{ 'task-2-fix-r1': () => { throw new Error('usage limit reached') } }, { 'task-2-fix-r1': () => null }, { 'task-2-re-review-r1': () => null }]) {
    const { result } = await run(start, { ...importantInTwo, ...fail })
    assert.equal(result.status, 'failed')
    assert.equal(result.tasks[1].state, 'in progress')
    assert.match(result.tasks[1].review, /fail, Needs fixes; 1 finding\(s\) open/)
    assert.match(result.open_findings.join('\n'), /T2 T2-1: rejected code.*users lose drafts.*open when the run failed/)
  }
})

test('a task that fails before its review is shown as not reviewed', async () => {
  const { result } = await run(start, { 'review-2': () => null })
  assert.equal(result.tasks[1].review, 'not reviewed yet')
})

test('the re-planner is told an in-progress task has not passed review', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned })
  assert.match(prompt('plan'), /has not passed review/)
})

test('the reviewer of a revised task is told it is a revision and to use cannot_verify', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned })
  assert.match(prompt('review-2'), /being revised \(flag changes\)/)
  assert.match(prompt('review-2'), /already on the branch before Base[\s\S]*cannot_verify/)
  assert.doesNotMatch(prompt('review-3'), /being revised/)
})

test('the final review runs on Opus at xhigh and must trace what a change removes', async () => {
  const { calls, prompt } = await run(start)
  const fr = calls.find(c => c.label === 'final-review')
  assert.equal(fr.opts.model, 'opus')
  assert.equal(fr.opts.effort, 'xhigh')
  const trace = /Before you judge a finding low or remote, or call it harmless, and for anything the change removes, moves or recreates \(a file, a directory, a worktree, saved state\), trace what later reads or relies on it, in this change and in the code around it\. Ask what breaks because it is gone, not only whether anything is lost\./
  assert.match(prompt('final-review'), trace)
  for (const l of ['review-1', 'implement-1']) assert.doesNotMatch(prompt(l), trace)
  assert.notEqual(calls.find(c => c.label === 'review-1').opts.effort, 'xhigh')
})

test('an implementer is told to leave the tree clean when it escalates', async () => {
  const { prompt } = await run(start)
  assert.match(prompt('implement-1'), /leave the working tree clean/)
})

const FOOTER = /\n---\nWritten by agents with \[dev-work\]\(https:\/\/github\.com\/sebmartin\/dev-work\)\.$/

test('the PR description always ends with the dev-work footer, added by the script', async () => {
  const { result, prompt } = await run(start)
  assert.match(result.pr_body, FOOTER)
  assert.match(prompt('write-up'), /one is added for you/)
})

test('a review round that rewrites the description gets the footer too, and one that does not returns none', async () => {
  const rewrites = { 'round-1-write-up': () => ({ replies: [{ id: 'PR1-1', reply: 'Fixed in abc1234: renamed.' }], pr_body: 'NEW-BODY' }) }
  assert.match((await run(round1, rewrites)).result.pr_body, FOOTER)
  assert.equal((await run(round1)).result.pr_body, '')
})

test('a review round that keeps the footer it was given still ends with exactly one', async () => {
  const keeps = { 'round-1-write-up': () => ({ replies: [{ id: 'PR1-1', reply: 'Fixed in abc1234: renamed.' }], pr_body: 'NEW-BODY\n\n---\nWritten by agents with [dev-work](https://github.com/sebmartin/dev-work).\n' }) }
  const body = (await run(round1, keeps)).result.pr_body
  assert.match(body, FOOTER)
  assert.equal(body.split('Written by agents with').length, 2)
  assert.match(body, /^NEW-BODY\n\n---\n/)
  // A description edited on GitHub comes back with CRLF; a reworded link or a missing period is still a footer.
  const crlf = { 'round-1-write-up': () => ({ replies: [], pr_body: 'NEW-BODY\r\n\r\n---\r\nWritten by agents with [dev-work](https://example.org/x)\r\n' }) }
  const b2 = (await run(round1, crlf)).result.pr_body
  assert.equal(b2.split('Written by agents with').length, 2)
  assert.match(b2, /^NEW-BODY\n\n---\n/)
})

test('the final write-up keeps exactly one footer when it writes one itself', async () => {
  const keeps = { 'write-up': () => ({ title: 'T', body: 'BODY\n\n---\nWritten by agents with [dev-work](https://github.com/sebmartin/dev-work).' }) }
  const body = (await run(start, keeps)).result.pr_body
  assert.equal(body.split('Written by agents with').length, 2)
  assert.match(body, FOOTER)
})

test('the round write-up is told the footer is added for it', async () => {
  const { prompt } = await run(round1)
  assert.match(prompt('round-1-write-up'), /without the footer at its end/)
})

test('round replies are asked to start with what happened', async () => {
  const { prompt } = await run(round1)
  assert.match(prompt('round-1-write-up'), /Fixed in <short commit id>/)
  assert.match(prompt('round-1-write-up'), /Not changed:/)
})

const keptPlan = tasks => () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: [], follow_ups: [], tasks })

test('a task marked kept that the earlier run did not finish is built', async () => {
  const { result, calls, prompt } = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'still right', from: 1 },
    { n: 2, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'looks fine', from: 2 }]) })
  const labels = calls.map(c => c.label)
  assert.ok(!labels.includes('implement-1'))
  assert.ok(labels.includes('implement-2'))
  assert.deepEqual(result.replan_counts, { kept: 1, revised: 0, new: 1, dropped: 0 })
  assert.match(prompt('final-review'), /does not record task 2 as done/)
  const inProgress = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 1, title: 'one', state: 'in progress' }] } }
  const r2 = await run(inProgress, { plan: keptPlan([{ n: 1, title: 'one', text: 'T', disposition: 'kept', reason: 'r', from: 1 }]) })
  assert.ok(r2.calls.some(c => c.label === 'implement-1'))
  assert.match(r2.prompt('implement-1'), /change what is on the branch/)
  assert.match(r2.prompt('review-1'), /being revised/)
  // Not started in the earlier run: nothing is on the branch, so no revision note reaches the implementer or reviewer.
  assert.doesNotMatch(prompt('implement-2'), /change what is on the branch|at least partly built/)
  assert.doesNotMatch(prompt('review-2'), /being revised|already on the branch before Base/)
  const noted = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 1, title: 'one', state: 'done' }, { task: 2, title: 'two', state: 'not started' }] } }
  const r3 = await run(noted, { plan: keptPlan([{ n: 1, title: 'two', text: 'T', disposition: 'kept', reason: 'r', from: 2 }]) })
  assert.doesNotMatch(r3.prompt('implement-1'), /change what is on the branch/)
  assert.doesNotMatch(r3.prompt('review-1'), /being revised/)
})

test('a kept task is matched to the earlier run by from, not by its new number', async () => {
  // The earlier run finished task 1 only. The re-planner renumbers: new task 1 says it comes from old task 2, which never ran.
  const renumbered = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'r', from: 2 },
    { n: 2, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r', from: 1 }]) })
  const labels = renumbered.calls.map(c => c.label)
  assert.ok(labels.includes('implement-1'))
  assert.ok(!labels.includes('implement-2'))
  // A kept task with no from at all is built, and its reason says why.
  const noFrom = await run(replanArgs, { plan: keptPlan([{ n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r' }]) })
  assert.ok(noFrom.calls.some(c => c.label === 'implement-1'))
  assert.match(noFrom.prompt('final-review'), /names no earlier task in from/)
  // Two kept tasks can't both claim the same finished task: the second is built.
  const dup = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r', from: 1 },
    { n: 2, title: 'one again', text: 'TASK ONE AGAIN', disposition: 'kept', reason: 'r', from: 1 }]) })
  assert.ok(!dup.calls.some(c => c.label === 'implement-1'))
  assert.ok(dup.calls.some(c => c.label === 'implement-2'))
})

test('a task kept by an earlier re-plan can be kept again through from', async () => {
  const second = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 2, title: 'two', state: 'kept', reason: 'still right' }] } }
  const { calls } = await run(second, { plan: keptPlan([{ n: 1, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'r', from: 2 }]) })
  assert.ok(!calls.some(c => c.label === 'implement-1'))
})

test('the re-plan schema requires from on no task', async () => {
  const { calls } = await run(replanArgs, { plan: replanned })
  const items = calls.find(c => c.label === 'plan').opts.schema.properties.tasks.items
  assert.ok(!items.required.includes('from'))
  assert.ok(items.properties.from)
})

test('a re-plan from the saved plan alone still accepts kept from the planner', async () => {
  const { calls } = await run({ ...start, replan: { source: 'saved-plan', plan: 'OLD-PLAN', tasks: [], rulings: [], backlog: [], open_findings: [], decision: '', head: sha('d') } }, { plan: replanned })
  assert.ok(!calls.some(c => c.label === 'implement-1'))
})

test('a failure during the final fix keeps the findings it was fixing', async () => {
  const finalFindings = { 'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1', text: 'broken thing' })], polish: [], pr_notes: [] }) }
  for (const fail of [{ 'final-fix': () => { throw new Error('usage limit reached') } }, { 'final-fix': () => null }, { 'final-re-review': () => null }]) {
    const { result } = await run(start, { ...finalFindings, ...fail })
    assert.equal(result.status, 'failed')
    assert.match(result.open_findings.join('\n'), /final F-1: broken thing.*open when the run failed/)
  }
})

test("a failure during a review round's fix loop keeps the feedback it was fixing", async () => {
  for (const fail of [{ 'round-1-fix-r1': () => { throw new Error('usage limit reached') } }, { 'round-1-fix-r1': () => null }, { 'round-1-re-review-r1': () => null }]) {
    const { result } = await run(round1, fail)
    assert.equal(result.status, 'failed')
    assert.match(result.open_findings.join('\n'), /round 1 PR1-1: rename x.*open when the run failed/)
  }
})

test('a finished build reports in fixed lines with its commit range', async () => {
  const { result } = await run(start)
  assert.equal(result.report, '- Build: done, eeeeeee..bbbbbbb. Tasks: 2 of 2')
})
test('a build report lists what was left out', async () => {
  const { result } = await run(start, { 'final-review': () => ({ summary: 'S', ready: 'Yes',
    findings: [F({ id: 'F-1', severity: 'low', likelihood: 'plausible', text: 'nit' })], polish: [], pr_notes: [] }) })
  assert.match(result.report, /^- For later: 1$/m); assert.doesNotMatch(result.report, /Needs you|Left out/)
})
test('a review round reports its comments by outcome and whether the description changed', async () => {
  const two = { ...start, feedback: [{ id: 'PR1-1', text: 'a' }, { id: 'PR1-2', text: 'b' }], round: 1, pr: 'DESC', head: sha('d') }
  const { result } = await run(two, { 'round-1-write-up': () => ({ replies: [], pr_body: 'NEW' }) })
  assert.equal(result.report, '- Review round 1: ddddddd..ccccccc. Threads: 2 changed\n- Description: updated')
})
test('a paused build reports the task it stopped at out of the plan\'s tasks', async () => {
  const { result } = await run(start, { 'implement-2': blocked,
    'rule-2-a1': () => ({ answer: '', escalate: false, rulings: ['Ruling: R2; why: w; cost if wrong: c'], question: asking }) })
  assert.equal(result.report, '- Build paused at task 2 of 2, eeeeeee..bbbbbbb')
})
test('a paused review round does not repeat its round in the report', async () => {
  const rd = { ...round1, feedback: [{ id: 'PR2-1', text: 'rename x' }], round: 2 }
  const a = await run(rd, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...held1('round-2') })
  assert.equal(a.result.status, 'paused'); assert.match(a.result.report, /^- Review round 2 paused, fffffff\.\.[0-9a-f]{7}/)
})
test('a failed build reports its stage, range and error', async () => {
  const { result } = await run(start, { 'review-1': () => { throw new Error('usage limit reached') } })
  assert.match(result.report, /^- Build failed at review-1, eeeeeee\.\.[0-9a-f]{7}: usage limit reached$/)
})
test('a re-plan\'s report counts kept tasks as built and leaves dropped ones out', async () => {
  const { result } = await run(replanArgs, { plan: replanned })
  assert.match(result.report, /^- Build: done, eeeeeee\.\.[0-9a-f]{7}\. Tasks: 3 of 3$/m)
})

test('a task finding is routed by the design\'s robustness level', async () => {
  const one = { 'review-1': () => ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ severity: 'medium', likelihood: 'remote' })], polish: [], pr_notes: [] }) }
  const prod = await run(start, one); assert.ok(prod.calls.some(c => c.label === 'task-1-raised'))
  const personal = await run({ ...start, design: 'Robustness: personal\n\nTHE-DESIGN' }, one)
  assert.ok(!personal.calls.some(c => /^task-1-/.test(c.label))); assert.equal(personal.result.backlog.length, 1)
  const proto = await run({ ...start, design: 'Robustness: prototype\n\nTHE-DESIGN' }, one)
  assert.equal(proto.result.dropped.length, 1); assert.equal(proto.result.backlog.length, 0)
})
test('a blocked finding goes to the fix loop and is re-reviewed; a raised one is fixed or declined without re-review', async () => {
  const { calls } = await run(start, { review: (p, l) => l === 'review-1' ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F(), F({ id: 'T1-2', severity: 'low', likelihood: 'likely' })], polish: [], pr_notes: [] }) : defaultsReview() })
  const fix = calls.find(c => c.label === 'task-1-fix-r1'); assert.match(fix.prompt, /T1-1/); assert.match(fix.prompt, /T1-2/)
  const rr = calls.find(c => c.label === 'task-1-re-review-r1'); assert.match(rr.prompt, /T1-1/); assert.doesNotMatch(rr.prompt, /T1-2/)
})
test('no reviewer schema has a fix field, Critical, Minor, must_fix or plan_mandated', async () => {
  const { calls } = await run(start)
  for (const c of calls) assert.doesNotMatch(JSON.stringify(c.opts.schema || {}), /"fix"|Critical|Minor|must_fix|plan_mandated|"declined"/, c.label)
})
test('the task reviewer and re-reviewer get the plan\'s Review Focus and Global Constraints, and the reviewers the test-weakening paragraph', async () => {
  const { prompt } = await run(start, { review: (p, l) => l === 'review-1' ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F()], polish: [], pr_notes: [] }) : defaultsReview() })
  for (const l of ['review-1', 'task-1-re-review-r1']) { assert.match(prompt(l), /RF/); assert.match(prompt(l), /GC/) }
  for (const l of ['review-1', 'final-review']) assert.ok(prompt(l).includes('Test weakening. A change that weakens an existing test is a blocking finding'))
  assert.doesNotMatch(prompt('review-1'), /never Minor/)
})
test('the planner writes Review Focus by the robustness level', async () => {
  const { prompt } = await run({ ...start, design: 'Robustness: prototype\n\nX' })
  assert.match(prompt('plan'), /robustness level is prototype/); assert.match(prompt('plan'), /none beyond the main path/)
})
test('there is no deferral check, and the write-up sees only reviewer-facing items', async () => {
  const { calls, prompt } = await run(start)
  assert.ok(!calls.some(c => /deferral/.test(c.label)))
  assert.doesNotMatch(prompt('write-up'), /Deferred minor findings|Set aside by the final review/)
})
test('a stale PR text note from a reviewer reaches the write-up and never pauses or blocks', async () => {
  const { result, prompt } = await run(start, { 'final-review': () => ({ summary: 'S', ready: 'Yes', findings: [], polish: [], pr_notes: ['The description still says v1.'] }) })
  assert.equal(result.status, 'done'); assert.match(prompt('write-up'), /The description still says v1\./)
})
test('implementers are told never to open a pull request', async () => {
  const { prompt } = await run(start); assert.match(prompt('implement-1'), /Never open a pull request/)
})
test('a gap the verifier confirms becomes a blocked completeness finding', async () => {
  const { prompt } = await run(start, { 'review-1': () => ({ ...defaultsReview(), cannot_verify: ['flag is read'] }), 'verify-1': () => ({ gaps: [F({ id: 'T1-G1', kind: 'completeness', severity: 'medium', likelihood: 'likely', text: 'cli.js:9 never reads the flag', case: 'the requirement as the task states it' })] }) })
  assert.match(prompt('task-1-fix-r1'), /- T1-G1 \(blocked · completeness · medium, likely\): cli\.js:9 never reads the flag Case: the requirement as the task states it/)
})
test('a raised finding from a re-review is given to one more implementer call, not re-reviewed', async () => {
  const { calls } = await run(start, { ...oneFinding,
    're-review': () => ({ results: [{ id: 'T1-1', addressed: true, evidence: 'x.js:1' }], new_findings: [], out_of_scope: [F({ id: 'T1-R1-1', severity: 'low', likelihood: 'likely', text: 'y.js:2 log typo' })] }) })
  const labels = calls.map(c => c.label)
  assert.ok(labels.indexOf('task-1-raised') > labels.indexOf('task-1-re-review-r1'))
  assert.match(calls.find(c => c.label === 'task-1-raised').prompt, /decline it with a reason in your report; these are not re-reviewed:\n- T1-R1-1 \(raised/)
  assert.ok(!labels.includes('task-1-re-review-r2'))
})
test('polish reaches the implementer with its exact replacement text', async () => {
  const { prompt } = await run(start, { 'review-1': () => ({ ...defaultsReview(), polish: [{ file: 'a.js', line: 3, text: 'const total = 0' }] }) })
  assert.match(prompt('task-1-raised'), /a\.js:3[\s\S]*const total = 0/)
})
test('a polish replacement holding backticks is fenced past them', async () => {
  const { prompt } = await run(start, { 'review-1': () => ({ ...defaultsReview(), polish: [{ file: 'a.md', line: 1, text: 'use ```js here' }] }) })
  assert.ok(prompt('task-1-raised').includes('````\nuse ```js here\n````'))
})

test('a blocked finding the round re-review raises cannot leave the loop on a reply from the fixer', async () => {
  let n = 0
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    'round-2-fix-r2': () => ({ ...fixDone(), items: [{ id: 'PR2R1-1', answer: 'reply', reason: 'not a problem' }] }),
    're-review': () => ({ results: [{ id: 'PR2-1', addressed: true, evidence: 'x.js:1' }, { id: 'PR2R1-1', addressed: true, evidence: 'x.js:2' }], new_findings: n++ ? [] : [F({ id: 'PR2R1-1', text: 'regression' })], out_of_scope: [] }),
    'round-2-case': () => ({ items: [] }), 'round-2-arbiter': () => ({ items: [] }) })
  const labels = calls.map(c => c.label)
  assert.ok(labels.includes('round-2-re-review-r2'), 'the finding is re-reviewed after the reply')
  assert.equal(result.status, 'done', JSON.stringify(result).slice(0, 300))
  assert.match(calls.find(c => c.label === 'round-2-fix-r2').prompt, /came from a re-review of your own changes/)
})
test('a blocked finding the round re-review raised and nobody fixed goes to the arbiter at the cap', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    'round-2-fix': p => ({ ...fixDone(), items: [...p.matchAll(/^- (PR[\w-]+)/gm)].map(m => ({ id: m[1], answer: 'reply', reason: 'no' })) }),
    're-review': () => ({ results: [{ id: 'PR2-1', addressed: true, evidence: 'x.js:1' }, { id: 'PR2R1-1', addressed: false, evidence: '' }], new_findings: [F({ id: 'PR2R1-1', text: 'regression' })], out_of_scope: [] }),
    'round-2-case': () => ({ items: [{ id: 'PR2R1-1', dispute: false, severity: '', likelihood: '', reason: 'stuck' }] }), 'round-2-arbiter': () => ({ items: [] }) })
  assert.ok(calls.some(c => c.label === 'round-2-case')); assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'PR2R1-1')
})
test("a user's edit item is applied as asked, with no test-first rule", async () => {
  const { prompt, result } = await run(round([{ id: 'PR2-1', disposition: 'edit', text: 'reword this comment' }]))
  const p = prompt('round-2-fix-r1')
  assert.match(p, /Edits the User Asked For/); assert.match(p, /reword this comment/)
  assert.doesNotMatch(p, /write a test that reproduces the failure/); assert.doesNotMatch(p, /Blocked Threads/)
  assert.equal(result.outcome['PR2-1'], 'change')
})

test('an undisputed held finding is not said to have been checked, and offers no builder case to accept', async () => {
  const { result } = await run(start, { ...stuck, ...held1('task-1') })
  assert.equal(result.status, 'paused')
  const q = result.question
  assert.doesNotMatch(q.question, /independent check held/); assert.match(q.question, /did not dispute/)
  assert.doesNotMatch(q.recommendation, /independent check/); assert.ok(!q.options.some(o => /builder's case/.test(o)))
  assert.match(q.why, /what stopped the fix: ran out of rounds/)
})
test('a disputed held finding keeps the arbiter wording and the builder-case option', async () => {
  const { result } = await run(start, { ...stuck, ...dispute('low', 'remote'), ...verdict(false, 'ARBITER-WHY') })
  assert.match(result.question.question, /an independent check held them/); assert.ok(result.question.options.some(o => /builder's case/.test(o)))
})
test('findings the arbiter re-routed before a pause carry across a re-plan into the write-up', async () => {
  const args = { ...replanArgs, replan: { ...replanArgs.replan, rerouted: ['round 1 T1-1 (blocked → backlog): x. Builder: B. Arbiter: A.'] } }
  const { result, prompt } = await run(args, { plan: replanned })
  assert.match(prompt('write-up'), /before the re-plan: round 1 T1-1 .*Builder: B\. Arbiter: A\./)
  assert.match(result.rerouted.join('\n'), /before the re-plan: round 1 T1-1/)
})

test('a re-plan of a run saved before dispositions reads its parked, surfaced, deferred, declined and follow_ups fields', async () => {
  const old = { source: 'paused', plan: 'OLD-PLAN', tasks: [], rulings: [], parked: ['OLD-PARKED'], surfaced: ['OLD-SURFACED'], deferred: ['OLD-DEFERRED'], declined: ['OLD-DECLINED'], follow_ups: ['OLD-FOLLOW'], decision: 'D', head: sha('d') }
  const { prompt } = await run({ ...start, replan: old }, { plan: replanned })
  for (const x of ['Open when the run ended:\n- OLD-PARKED\n- OLD-SURFACED', 'Backlog:\n- OLD-DEFERRED\n- OLD-DECLINED\n- OLD-FOLLOW']) assert.ok(prompt('plan').includes(x), x)
})
test('a gap the verifier confirms is routed from the values it judged, at the design\'s level', async () => {
  const one = { 'review-1': () => ({ ...defaultsReview(), cannot_verify: ['odd input handled'] }) }
  const gap = over => ({ 'verify-1': () => ({ gaps: [F({ id: 'T1-G1', kind: 'completeness', severity: 'low', likelihood: 'remote', text: 'cli.js:9 odd input', case: 'c', ...over })] }) })
  const proto = await run({ ...start, design: 'Robustness: prototype\n\nD' }, { ...one, ...gap({}) })
  assert.ok(!proto.calls.some(c => c.label === 'task-1-fix-r1'))
  assert.match(proto.prompt('verify-1'), /never a fix/)
})
