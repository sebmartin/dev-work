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

// An agent is known by its progress heading and its short name under it.
const key = (phase, name) => `${phase} | ${name}`
// The stand-in an agent gets by default: its name without the attempt or round suffix, with the final review and a revision's write-up told apart.
const kind = (phase, name) => { const base = name.replace(/ [ar]\d+$/, '')
  return phase === 'Final review' && base === 'review' ? 'final-review' : phase.startsWith('Revision ') && base === 'write-up' ? 'revision-write-up' : base === 'raised' ? 'fix' : base }
// The step headings of a start: the default plan builds tasks one and two.
const S1 = 'Build step 1/2: one', S2 = 'Build step 2/2: two'

// What each agent returns, by kind, unless a test overrides it by key or kind. Every re-review closes what it was
// given, with evidence; every review is clean except where a test says otherwise.
const defaultsReview = () => ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Approved', findings: [], polish: [], pr_notes: [] })
// A finding as a reviewer reports it: a failure with kind, severity, likelihood and a case, never a fix.
const F = over => ({ id: 'T1-1', kind: 'defect', severity: 'high', likelihood: 'likely', text: 'x.js:1 breaks', case: 'empty input', ...over })
// The step number in a build step's key.
const stepOf = k => Number((/^Build step (\d+)\//.exec(k) || [])[1])
const defaults = {
  plan: () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: ['an assumption'], follow_ups: ['a follow-up'],
    tasks: [{ n: 1, title: 'one', text: 'TASK ONE' }, { n: 2, title: 'two', text: 'TASK TWO' }] }),
  'pre-flight': () => ({ scan: ['row'], task_models: [{ task: 1, model: 'sonnet' }, { task: 2, model: 'haiku' }], rulings: ['Ruling: PREFLIGHT-RULING; why: w; cost if wrong: c'] }),
  implement: (p, k) => ({ status: 'DONE', head_sha: stepOf(k) === 1 ? sha('a') : sha('b'), summary: 'ok', report: `REPORT-OF-implement-${stepOf(k)}`, red: `RED-OF-implement-${stepOf(k)}` }),
  review: () => defaultsReview(),
  verify: () => ({ gaps: [] }),
  fix: p => ({ status: 'DONE', head_sha: sha('c'), summary: 'fixed', report: 'FIX-REPORT', red: 'not applicable: fix', items: [...p.matchAll(/^- (PR[\w-]+)/gm)].map(m => ({ id: m[1], answer: 'change', reason: 'fixed' })),
    raised_answers: [...p.matchAll(/^- ([\w-]+) \(raised/gm)].map(m => ({ id: m[1], fixed: true, reason: '' })) }),
  're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: 'x.js:1' })), new_findings: [], out_of_scope: [], pr_notes: [] }),
  'final-review': () => ({ summary: 'FINAL-SUMMARY', ready: 'Yes', findings: [], polish: [], pr_notes: [] }),
  'write-up': () => ({ title: 'PR-TITLE', body: 'PR-BODY' }),
  'revision-write-up': p => ({ replies: [...p.matchAll(/^- (PR[\w-]+): /gm)].map(m => ({ id: m[1], reply: 'done' })), pr_body: '' }),
}
// The headings of the build steps that ran an implementer, in order.
const built = calls => calls.filter(c => c.name === 'implement').map(c => c.phase)

async function run(args, overrides = {}) {
  const calls = []
  const agent = async (prompt, opts) => {
    const phase = opts.phase, name = opts.label, k = key(phase, name), kd = kind(phase, name)
    calls.push({ phase, name, key: k, prompt, opts })
    const respond = overrides[k] || overrides[kd] || defaults[kd]
    if (!respond) throw new Error(`no stand-in for agent ${k}`)
    return respond(prompt, k, calls)
  }
  const context = vm.createContext({ args, agent, phase: () => {}, log: () => {} })
  const result = await vm.runInContext(`(async () => {\n${SCRIPT}\n})()`, context)
  // The result comes from another realm; a JSON round trip makes it plain data for the assertions.
  return { result: JSON.parse(JSON.stringify(result)), calls, prompt: k => (calls.find(c => c.key === k) || {}).prompt }
}

const PATHS = { design: '.dev-work/design.md', pr_template: '.dev-work/pr-template.md', previous_plan: '.dev-work/previous-plan.md', decision: '.dev-work/decision.md', pr_body: '.dev-work/pr-body.md' }
const H = { design: sha('1'), pr_template: sha('2'), previous_plan: sha('3'), decision: sha('4'), pr_body: sha('5') }
const file = (name, hash = H[name]) => ({ path: PATHS[name], hash })
const BT = '`'
const AT = name => `${BT}${PATHS[name]}${BT} (version ${BT}${H[name]}${BT})`
const INPUTS_LINE = `Input files, if any, are in .dev-work/inputs/; the design, ${AT('design')}, says what each one is.`
// The first line holding s that is not the inputs sentence, which names the design too.
const lineWith = (p, s) => p.split('\n').find(l => l.includes(s) && !l.includes('.dev-work/inputs/')) || ''
const TAG = '20261218T0242Z'
const start = { base: BASE, run_tag: TAG,
  files: { design: file('design'), pr_template: file('pr_template') }, robustness: 'production' }
const revisionFiles = { design: file('design'), pr_body: file('pr_body') }
const replanFiles = { design: file('design'), pr_template: file('pr_template'), previous_plan: file('previous_plan') }

test('a start runs every stage to done and returns what develop reads', async () => {
  const { result, calls } = await run(start)
  assert.equal(result.status, 'done')
  for (const key of ['final_head', 'plan', 'pr_title', 'pr_body', 'follow_ups', 'rulings', 'backlog', 'dropped', 'rerouted', 'pr_notes', 'open_findings', 'tasks', 'report']) assert.ok(key in result, `result has ${key}`)
  assert.equal(result.pr_title, 'PR-TITLE')
  assert.deepEqual(calls.map(c => c.name), ['plan', 'pre-flight', 'implement', 'review', 'implement', 'review', 'review', 'write-up'])
})

test('every agent runs as a dev-work worker', async () => {
  const { calls } = await run(start)
  for (const c of calls) assert.equal(c.opts.agentType, 'dev-work:worker', c.key)
})

test('prompts carry the rulings, the staged inputs, and the implementer report and failing run', async () => {
  const { prompt } = await run(start)
  assert.match(prompt(key(S2, 'implement')), /PREFLIGHT-RULING/)
  assert.ok(prompt(key(S1, 'implement')).includes(INPUTS_LINE))
  assert.match(prompt(key(S1, 'review')), /REPORT-OF-implement-1/)
  assert.match(prompt(key(S1, 'review')), /RED-OF-implement-1/)
  assert.ok(prompt(key('Write-up', 'write-up')).includes(AT('pr_template')))
})

test('the planner writes the plan to .dev-work/implementation-plan.md', async () => {
  const { prompt } = await run(start)
  assert.match(prompt(key('Plan', 'plan')), /\.dev-work\/implementation-plan\.md/)
})

test('a failed run returns the plan, each task\'s outcome, the rulings and the findings', async () => {
  const { result } = await run(start, { [key(S2, 'review')]: () => null })
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, `${S2}, review`)
  assert.equal(result.head, sha('b'))
  assert.match(result.plan, /TASK TWO/)
  assert.deepEqual(result.tasks.map(t => [t.task, t.state]), [[1, 'done'], [2, 'in progress']])
  assert.equal(result.tasks[1].commits, `${sha('a').slice(0, 7)}..${sha('b').slice(0, 7)}`)
  assert.match(result.rulings.join('\n'), /PREFLIGHT-RULING/)
  for (const key of ['backlog', 'dropped', 'rerouted', 'pr_notes', 'open_findings']) assert.ok(Array.isArray(result[key]), key)
  for (const key of ['deferred', 'declined', 'verdicts']) assert.ok(!(key in result), key)
})

test('an agent that throws ends the run with a failed result that keeps its state', async () => {
  const { result } = await run(start, { [key(S2, 'implement')]: () => { throw new Error('usage limit reached') } })
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, `${S2}, implement`)
  assert.match(result.error, /usage limit reached/)
  assert.deepEqual(result.tasks.map(t => t.state), ['done', 'in progress'])
})

const oneFinding = { [key(S1, 'review')]: () => ({ spec_verdict: 'fail', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ text: 'broken', case: 'users lose drafts' })], polish: [], pr_notes: [] }) }

test('a fix round sees each finding with its disposition and case', async () => {
  const { prompt } = await run(start, oneFinding)
  assert.match(prompt(key(S1, 'fix r1')), /- T1-1 \(blocked · defect · high, likely\): broken Case: users lose drafts/)
  assert.match(prompt(key(S1, 'fix r1')), /can't be fixed without changing the design/)
})

test('a review finding gets a fix round and a re-review', async () => {
  const { calls, result } = await run(start, oneFinding)
  const keys = calls.map(c => c.key)
  assert.ok(keys.includes(key(S1, 'fix r1')) && keys.includes(key(S1, 're-review r1')))
  assert.equal(result.tasks[0].rounds, 1)
})

test('a finding marked addressed without evidence stays open', async () => {
  const noEvidence = { 're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: '' })), new_findings: [], out_of_scope: [] }),
    [key(S1, 'case')]: () => ({ items: [] }), [key(S1, 'arbiter')]: () => ({ items: [] }) }
  const { calls } = await run(start, { ...oneFinding, ...noEvidence })
  const keys = calls.map(c => c.key)
  assert.ok(keys.includes(key(S1, 'fix r2')), 'a second fix round runs')
  assert.ok(keys.includes(key(S1, 'case')), 'the builder states its case after the cap')
})

const asking = { question: 'Keep the old flag?', reason: 'expensive to reverse', why: 'w', if_guessed: 'users lose settings', options: ['keep', 'drop'], recommendation: 'keep' }
// Stand-ins that hold the finding: the builder doesn't dispute it and the arbiter has nothing to accept.
const held1 = heading => ({ [key(heading, 'case')]: () => ({ items: [{ id: 'T1-1', dispute: false, severity: '', likelihood: '', reason: 'ran out of rounds' }] }), [key(heading, 'arbiter')]: () => ({ items: [] }) })
const blocked = () => ({ status: 'BLOCKED', head_sha: sha('b'), summary: 'stuck', report: 'stuck', red: 'not applicable: blocked' })

test('a ruler question at a task pauses the run and keeps everything done so far', async () => {
  const { result, calls } = await run(start, { [key(S2, 'implement')]: blocked,
    [key(S2, 'rule a1')]: () => ({ answer: '', escalate: false, rulings: ['Ruling: R2; why: w; cost if wrong: c'], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.question, asking)
  assert.equal(result.at, 'task 2')
  assert.equal(result.head, sha('b'))
  assert.deepEqual(result.tasks.map(t => t.state), ['done', 'in progress'])
  assert.match(result.rulings.join('\n'), /PREFLIGHT-RULING[\s\S]*R2/)
  assert.ok(!calls.some(c => ['Final review', 'Write-up'].includes(c.phase)))
})

test('the ruler asking at pre-flight pauses before any task is built', async () => {
  const { result, calls } = await run(start, { 'pre-flight': () => ({ scan: [], task_models: [], rulings: [], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.equal(result.at, 'pre-flight')
  assert.deepEqual(result.tasks.map(t => t.state), ['not started', 'not started'])
  assert.ok(!calls.some(c => c.name.startsWith('implement')))
})

test('the ruler offers a question instead of a stop', async () => {
  const { calls, prompt } = await run(start)
  const schema = calls.find(c => c.key === key('Plan', 'pre-flight')).opts.schema
  assert.ok('question' in schema.properties && !('stop' in schema.properties))
  assert.match(prompt(key('Plan', 'pre-flight')), /expensive to reverse/)
  assert.match(prompt(key('Plan', 'pre-flight')), /scope creep/)
})

test('an implementer still blocked after three dispatches produces a question', async () => {
  const again = () => ({ answer: 'try again', escalate: false, rulings: [] })
  const { result, calls } = await run(start, { implement: blocked, [key(S1, 'rule a1')]: again, [key(S1, 'rule a2')]: again, [key(S1, 'ask')]: () => ({ rulings: [], question: asking }) })
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.question, asking)
  assert.ok(calls.some(c => c.key === key(S1, 'ask')))
})

test('an implementer still blocked with no question from the ruler still pauses', async () => {
  const again = () => ({ answer: 'try again', escalate: false, rulings: [] })
  const { result } = await run(start, { implement: blocked, [key(S1, 'rule a1')]: again, [key(S1, 'rule a2')]: again, [key(S1, 'ask')]: () => ({ rulings: [] }) })
  assert.equal(result.status, 'paused')
  assert.match(result.question.question, /Task 1/)
})

const fixDone = () => ({ status: 'DONE', head_sha: sha('c'), summary: 'fixed', report: 'FIX-REPORT', red: 'not applicable: fix' })
const round = items => ({ ...start, files: revisionFiles, feedback: items, revision: 2, head: sha('d') })
test('the round prompt asks for a change, a reasoned reply or a question, and a failing test before a blocked fix', async () => {
  const { prompt } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 'breaks on empty input' }]))
  const p = prompt(key('Revision 2', 'fix r1'))
  assert.doesNotMatch(p, /A reviewer left this feedback/); assert.match(p, /a change, a reply that changes nothing and gives the reason, or a question/)
  assert.match(p, /write a test that reproduces the failure before fixing/); assert.match(p, /can't make the test fail/)
})
test('a blocked item answered with a reply or a question leaves the fix loop without a re-review verdict', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), { [key('Revision 2', 'fix r1')]: () => ({ ...fixDone(), items: [{ id: 'PR2-1', answer: 'reply', reason: 'the test passes before any change' }] }) })
  assert.ok(!calls.some(c => c.key === key('Revision 2', 're-review r1'))); assert.equal(result.outcome['PR2-1'], 'reply')
  assert.match(result.replies[0].reply, /answer=reply -->$/)
})
test('a blocked item answered with a change is re-reviewed and marked as a change', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]))
  assert.ok(calls.some(c => c.key === key('Revision 2', 're-review r1'))); assert.equal(result.outcome['PR2-1'], 'change')
  assert.equal(result.pr_status, 'pending_review'); assert.match(result.replies[0].reply, /status=pending_review answer=change -->$/)
  assert.equal(result.report, '- Revision 2: ddddddd..ccccccc. Threads: 1 changed')
})
test('raised items are fixed or declined in round 1 and never re-reviewed', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'raised', text: 't' }]), { [key('Revision 2', 'fix r1')]: () => ({ ...fixDone(), items: [{ id: 'PR2-1', answer: 'reply', reason: 'declined: x' }] }) })
  assert.ok(!calls.some(c => /re-review/.test(c.name)))
})
test('a polish-only round makes one commit and leaves the PR ready_to_merge', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'rename', path: 'a.js', start_line: 3, line: 3, replacement: 'const total = 0' }]), {
    [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'clearer' }], head_sha: sha('f'), test_command: 'node --test' }),
    [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-const n = 0\n+const total = 0\n', test_exit: 0, images: [{ id: 'PR2-1', text: 'const total = 0' }] }) })
  assert.equal(result.pr_status, 'ready_to_merge'); assert.ok(!calls.some(c => /^fix r|re-review/.test(c.name)))
  assert.equal(result.replies[0].reply, `Applied in ${sha('f').slice(0, 7)}.\n\n<!-- dev-work:develop revision=2 status=ready_to_merge answer=change -->`)
  assert.equal(result.final_head, sha('f')); assert.equal(result.pr_body, ''); assert.ok(!calls.some(c => c.key === key('Revision 2', 'write-up')))
  assert.equal(result.report, `- Revision 2: ddddddd..fffffff. Threads: 1 changed\n- Polish: applied`)
})
test('a polish commit outside the accepted ranges sends the PR back for a normal round', async () => {
  const items = [{ id: 'PR2-1', disposition: 'polish', text: 'rename', path: 'a.js', start_line: 3, line: 3, replacement: 'const total = 0' }]
  const polish = { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 'node --test' }) }
  for (const check of [{ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -9 +9 @@\n-x\n+y\n', test_exit: 0 }, { commits: 2, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 0 },
    { commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 1 }, { commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+something else\n', test_exit: 0 },
    { commits: 1, diff: '--- a/b.js\n+++ b/b.js\n@@ -3 +3 @@\n-a\n+const total = 0\n', test_exit: 0 }]) {
    const { result } = await run(round(items), { ...polish, [key('Revision 2', 'polish check')]: () => ({ images: [{ id: 'PR2-1', text: 'const total = 0' }], ...check }) }); assert.equal(result.pr_status, 'pending_review')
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
    const { result } = await run(round(items), { [key('Revision 2', 'polish')]: () => ({ decisions: items.map(i => ({ id: i.id, accept: true, reason: 'ok' })), head_sha: sha('f'), test_command: 'node --test' }), [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff, test_exit: 0, images: [{ id: 'PR2-1', text: 'x\ny' }, { id: 'PR2-2', text: 'z' }] }) })
    assert.equal(result.pr_status, ok ? 'ready_to_merge' : 'pending_review', name)
  }
})
test('a polish with no test command is sent back for a normal round', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'r', path: 'a.js', start_line: 3, line: 3, replacement: 'x' }]), { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: '' }), [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+x\n', test_exit: 1, images: [{ id: 'PR2-1', text: 'x' }] }) })
  assert.match(calls.find(c => c.key === key('Revision 2', 'polish check')).prompt, /There is no test command/)
  assert.equal(result.pr_status, 'pending_review')
})
test('a polish commit whose content differs from the accepted replacement is sent back', async () => {
  const items = [{ id: 'PR2-1', disposition: 'polish', text: 'a', path: 'a.js', start_line: 3, line: 4, replacement: 'const total = 0\nreturn total' }]
  const polish = { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 'node --test' }) }
  const H = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n'
  const good = { commits: 1, test_exit: 0, diff: H + '@@ -3,2 +3,2 @@\n-a\n-b\n+const total = 0\n+return total\n', images: [{ id: 'PR2-1', text: 'const total = 0\nreturn total' }] }
  const bad = [
    { ...good, diff: H + '@@ -3,2 +2,0 @@\n-a\n-b\n', images: [{ id: 'PR2-1', text: '' }] }, // deletes both lines
    { ...good, diff: H + '@@ -3,2 +3 @@\n-a\n-b\n+const total = 0\n', images: [{ id: 'PR2-1', text: 'const total = 0' }] }, // only the first line
    { ...good, diff: H + '@@ -3,2 +3,4 @@\n-a\n-b\n+const total = 0\n+return total\n+const total = 0\n+return total\n', images: [{ id: 'PR2-1', text: 'const total = 0\nreturn total' }, { id: 'x', text: '' }].slice(0, 1).map(i => ({ ...i, text: 'const total = 0\nreturn total\nconst total = 0\nreturn total' })) }, // twice
    { ...good, images: [] }]
  assert.equal((await run(round(items), { ...polish, [key('Revision 2', 'polish check')]: () => good })).result.pr_status, 'ready_to_merge')
  for (const b of bad) assert.equal((await run(round(items), { ...polish, [key('Revision 2', 'polish check')]: () => b })).result.pr_status, 'pending_review')
  const { prompt } = await run(round(items), { ...polish, [key('Revision 2', 'polish check')]: () => good })
  assert.match(prompt(key('Revision 2', 'polish check')), /git show f{40}:a\.js \| sed -n '3,4p'/)
})
test('polish runs before any fix commit, on the reviewed head', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-2', accept: false, reason: 'no' }], head_sha: sha('d'), test_command: '' }) })
  const keys = calls.map(c => c.key); assert.ok(keys.indexOf(key('Revision 2', 'polish')) < keys.indexOf(key('Revision 2', 'fix r1')))
})
test('a declined polish suggestion is answered with its reason and makes no commit check', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: false, reason: 'The name matches the API.' }], head_sha: sha('d'), test_command: '' }) })
  assert.ok(!calls.some(c => c.key === key('Revision 2', 'polish check'))); assert.match(result.replies[0].reply, /^The name matches the API\./)
  assert.equal(result.pr_status, 'ready_to_merge'); assert.equal(result.outcome['PR2-1'], 'reply')
})
test('an unclosed comment opener in agent text stays as written and does not hide the develop marker', async () => {
  const mark = /<!-- dev-work:develop revision=2 status=\w+ answer=\w+ -->$/
  const last = body => body.match(/<!--[^<>]*-->/g).pop()
  const decl = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: false, reason: 'A stray `<!--` stays.' }], head_sha: sha('d'), test_command: '' }) })
  assert.match(decl.result.replies[0].reply, mark); assert.match(last(decl.result.replies[0].reply), /^<!-- dev-work:develop /)
  const wu = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), { [key('Revision 2', 'write-up')]: () => ({ replies: [{ id: 'PR2-1', reply: 'Skips a stray `<!--` now.' }], pr_body: '' }) })
  const r = wu.result.replies.find(x => x.id === 'PR2-1').reply
  assert.match(r, mark); assert.match(last(r), /^<!-- dev-work:develop /)
  assert.match(r, /a stray `<!--` now/); assert.doesNotMatch(r, /&lt;/)
})
test('a polish round with other items stays pending_review and replies to every item', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'polish', text: 'p', path: 'a.js', start_line: 1, line: 1, replacement: 'z' }]), { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-2', accept: false, reason: 'no' }], head_sha: sha('d'), test_command: '' }) })
  assert.equal(result.pr_status, 'pending_review'); assert.deepEqual(result.replies.map(r => r.id).sort(), ['PR2-1', 'PR2-2'])
  assert.match(result.replies.find(r => r.id === 'PR2-2').reply, /status=pending_review answer=reply -->$/)
})
test('a polish suggestion without start_line is checked as the single line it gives', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'p', path: 'a.js', line: 3, replacement: 'z' }]), {
    [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 't' }),
    [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff: '--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-a\n+z\n', test_exit: 0, images: [{ id: 'PR2-1', text: 'z' }] }) })
  assert.equal(result.pr_status, 'ready_to_merge')
})
const round1 = { ...start, files: revisionFiles, feedback: [{ id: 'PR1-1', disposition: 'blocked', text: 'rename x' }], revision: 1, head: sha('f') }

test('the re-review asks for new findings as failures with kind, severity, likelihood and a case', async () => {
  const { prompt } = await run(start, oneFinding)
  assert.match(prompt(key(S1, 're-review r1')), /It carries no fix, at any severity/)
  assert.doesNotMatch(prompt(key(S1, 're-review r1')), /never Minor/)
})

test('a failed review round returns well-formed state', async () => {
  const { result } = await run(round1, { [key('Revision 1', 'write-up')]: () => null })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.tasks, [])
})

test('a held finding in a review round pauses it with the round and its feedback', async () => {
  const { result, calls } = await run(round1, {
    're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...held1('Revision 1') })
  assert.equal(result.status, 'paused')
  assert.equal(result.revision, 1)
  assert.deepEqual(result.feedback, round1.feedback)
  assert.equal(result.held[0].id, 'PR1-1')
  assert.ok(!calls.some(c => c.key === key('Revision 1', 'write-up')))
})

const replanArgs = { ...start, files: { ...replanFiles, decision: file('decision') }, replan: { source: 'paused', tasks: [{ task: 1, title: 'one', state: 'done', commits: 'aaaaaaa..bbbbbbb' }],
  rulings: ['Ruling: OLD; why: w; cost if wrong: c'], backlog: ['OLD-BACKLOG'], open_findings: ['OLD-OPEN'], head: sha('d') } }
const replanned = () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: [], follow_ups: [], tasks: [
  { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'still right', from: 1 },
  { n: 2, title: 'two', text: 'TASK TWO', disposition: 'revised', reason: 'flag changes' },
  { n: 3, title: 'three', text: 'TASK THREE', disposition: 'new', reason: 'the decision' },
  { n: 4, title: 'four', text: 'TASK FOUR', disposition: 'dropped', reason: 'no longer wanted' }] })
// The step headings of a run on `replanned`: tasks two and three are built, as steps 1 and 2.
const RS1 = 'Build step 1/2: two', RS2 = 'Build step 2/2: three'

test('re-plan mode skips kept tasks and builds revised and new ones', async () => {
  const { result, calls, prompt } = await run(replanArgs, { plan: replanned })
  assert.deepEqual(built(calls), [RS1, RS2])
  assert.match(prompt(key(RS1, 'review')), new RegExp(`Base: ${sha('d')}`))
  assert.match(prompt(key('Final review', 'review')), new RegExp(`Base: ${BASE}`))
  assert.match(prompt(key(RS1, 'implement')), /being revised/)
  assert.deepEqual(result.replan_counts, { kept: 1, revised: 1, new: 1, dropped: 1 })
  assert.deepEqual(result.tasks.map(t => t.state), ['kept', 'done', 'done', 'dropped'])
  assert.equal(result.status, 'done')
})

test('the re-planner gets the old plan, the outcomes, the rulings, the decision and the findings', async () => {
  const { prompt, calls } = await run(replanArgs, { plan: replanned })
  for (const x of [AT('previous_plan'), 'aaaaaaa..bbbbbbb', 'Ruling: OLD', AT('decision'), 'Backlog:\n- OLD-BACKLOG', 'Open when the run ended:\n- OLD-OPEN', 'turned out to be missing something', 'reused by default']) assert.ok(prompt(key('Plan', 'plan')).includes(x), x)
  assert.doesNotMatch(prompt(key('Plan', 'plan')), /Deferred:|declined/)
  assert.ok(calls.find(c => c.key === key('Plan', 'plan')).opts.schema.properties.tasks.items.required.includes('disposition'))
  assert.match(prompt(key(RS1, 'implement')), /Ruling: OLD/)
})

test('a ruling the pre-flight withdraws is not carried', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned,
    'pre-flight': () => ({ scan: [], task_models: [], rulings: [], withdrawn: ['Ruling: OLD; why: w; cost if wrong: c'] }) })
  assert.doesNotMatch(prompt(key(RS1, 'implement')), /Ruling: OLD/)
})

test('a withdrawn ruling is matched whole, not as a substring of other carried rulings', async () => {
  const args = { ...replanArgs, replan: { ...replanArgs.replan, rulings: ['Ruling: OLD; why: w; cost if wrong: c', 'Ruling: OLD; why: other; cost if wrong: c'] } }
  const { prompt } = await run(args, { plan: replanned,
    'pre-flight': () => ({ scan: [], task_models: [], rulings: [], withdrawn: ['Ruling: OLD', 'Before the re-plan: Ruling: OLD; why: w; cost if wrong: c'] }) })
  assert.match(prompt(key(RS1, 'implement')), /why: other/)
  assert.doesNotMatch(prompt(key(RS1, 'implement')), /why: w;/)
})

test('a re-plan after a failed re-plan still shows the planner the decision that caused it', async () => {
  const { prompt } = await run({ ...replanArgs, replan: { ...replanArgs.replan, source: 'failed' } }, { plan: replanned })
  assert.ok(prompt(key('Plan', 'plan')).includes(AT('decision')))
  assert.match(prompt(key('Plan', 'plan')), /operational reason/)
})

test('a re-plan from the saved plan alone treats every task as unverified', async () => {
  const { prompt } = await run({ ...start, files: replanFiles, replan: { source: 'saved-plan', tasks: [], rulings: [], backlog: [], open_findings: [], head: sha('d') } }, { plan: replanned })
  assert.match(prompt(key('Plan', 'plan')), /unverified/)
})

test('the planner and the write-up both call follow_ups deliberate scope cuts', async () => {
  const { prompt } = await run(start)
  assert.match(prompt(key('Plan', 'plan')), /goes in follow_ups, as a deliberate scope cut/); assert.doesNotMatch(prompt(key('Plan', 'plan')), /Follow-ups/)
  assert.match(prompt(key('Write-up', 'write-up')), /Deliberate scope cuts:/)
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
  assert.deepEqual(built(calls), [S1, S2])
  assert.deepEqual(result.replan_counts, { kept: 0, revised: 0, new: 2, dropped: 0 })
})

test('a re-plan without a valid head fails before planning', async () => {
  for (const head of [undefined, '', 'HEAD', sha('d').slice(0, 7)]) {
    const { result, calls } = await run({ ...replanArgs, replan: { ...replanArgs.replan, head } })
    assert.equal(calls.length, 0, String(head))
    assert.equal(result.status, 'failed')
    assert.equal(result.stage, 'Plan, re-plan')
    assert.match(result.error, /head/)
    assert.equal(result.head, BASE)
    assert.deepEqual(result.tasks, [])
  }
})

const noEvidenceRe = { 're-review': p => ({ results: [...p.matchAll(/^- ([A-Z0-9][\w-]*) \(/gm)].map(m => ({ id: m[1], addressed: true, evidence: '' })), new_findings: [], out_of_scope: [] }) }

const stuck = { review: (p, k) => k === key(S1, 'review') ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F()], polish: [], pr_notes: [] }) : defaultsReview(),
  're-review': () => ({ results: [{ id: 'T1-1', addressed: false, evidence: '' }], new_findings: [], out_of_scope: [] }) }
const dispute = (sev, lik, reason = 'BUILDER-WHY', heading = S1, id = 'T1-1') => ({ [key(heading, 'case')]: () => ({ items: [{ id, dispute: true, severity: sev, likelihood: lik, reason }] }) })
const verdict = (accept, reason, heading = S1, id = 'T1-1') => ({ [key(heading, 'arbiter')]: () => ({ items: [{ id, accept, reason }] }) })
test('a blocked finding open at the cap goes to the builder\'s case, then the arbiter, once', async () => {
  const { calls } = await run(start, { ...stuck, ...dispute('high', 'remote', 'needs a hand-edited file'), ...verdict(true, 'agreed') })
  assert.equal(calls.filter(c => c.key === key(S1, 'case')).length, 1); assert.equal(calls.filter(c => c.key === key(S1, 'arbiter')).length, 1)
  assert.match(calls.find(c => c.key === key(S1, 'arbiter')).prompt, /needs a hand-edited file/)
  assert.equal(calls.find(c => c.key === key(S1, 'arbiter')).opts.model, 'opus')
  assert.equal(calls.find(c => c.key === key(S1, 'arbiter')).opts.effort, 'high')
})
test('an accepted dispute re-routes the finding with both reasons and reaches the write-up', async () => {
  const { result, prompt } = await run(start, { ...stuck, ...dispute('high', 'remote'), ...verdict(true, 'ARBITER-WHY') })
  assert.equal(result.status, 'done'); assert.match(result.rerouted[0], /raised/); assert.match(prompt(key('Write-up', 'write-up')), /BUILDER-WHY[\s\S]*ARBITER-WHY|ARBITER-WHY[\s\S]*BUILDER-WHY/)
  assert.match(result.rerouted[0], /T1 T1-1 \(high, likely → raised: high, remote\)/)
})
test('an accepted dispute that routes to the backlog is also recorded there', async () => {
  const { result } = await run({ ...start, robustness: 'personal' }, { ...stuck, ...dispute('medium', 'remote'), ...verdict(true, 'a') })
  assert.equal(result.status, 'done'); assert.equal(result.backlog.length, 1); assert.match(result.rerouted[0], /backlog/)
})
test('a held finding pauses the run with both sides\' arguments', async () => {
  const { result } = await run(start, { ...stuck, ...dispute('low', 'remote'), ...verdict(false, 'ARBITER-WHY') })
  assert.equal(result.status, 'paused'); assert.match(result.question.why, /BUILDER-WHY/); assert.match(result.question.why, /ARBITER-WHY/); assert.equal(result.held[0].id, 'T1-1')
  assert.equal(result.question.reason, 'expensive to reverse'); assert.equal(result.question.options.length, 3)
  assert.match(result.question.question, /still blocked after the fix rounds/); assert.match(result.open_findings.join('\n'), /T1 T1-1: .*open when the run paused/)
})
test('a finding the builder doesn\'t dispute, or the arbiter skips, is held', async () => {
  const { result } = await run(start, { ...stuck, ...held1(S1) })
  assert.equal(result.status, 'paused')
  const b = await run(start, { ...stuck, ...dispute('high', 'remote'), [key(S1, 'arbiter')]: () => ({ items: [] }) })
  assert.equal(b.result.status, 'paused')
})
test('a dispute whose new values still route to blocked is held', async () => {
  const { result } = await run(start, { ...stuck, ...dispute('medium', 'plausible', 'r'), ...verdict(true, 'a') })
  assert.equal(result.status, 'paused')
})
test('a failed case agent fails the run', async () => {
  const { result } = await run(start, { ...stuck, [key(S1, 'case')]: () => null })
  assert.equal(result.status, 'failed')
})
test('the final review pauses on a held finding', async () => {
  const { result } = await run(start, { ...noEvidenceRe, 'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1', text: 'broken thing' })], polish: [], pr_notes: [] }),
    [key('Final review', 'case')]: () => ({ items: [{ id: 'F-1', dispute: true, severity: 'low', likelihood: 'remote', reason: 'BUILDER-WHY' }] }), [key('Final review', 'arbiter')]: () => ({ items: [{ id: 'F-1', accept: false, reason: 'ARBITER-WHY' }] }) })
  assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'F-1'); assert.match(result.question.why, /ARBITER-WHY/)
  assert.match(result.open_findings.join('\n'), /final F-1: broken thing.*open when the run paused/)
})
test('a review round pauses on a held finding', async () => {
  const { result } = await run({ ...round1, revision: 2, feedback: [{ id: 'PR2-1', text: 'rename x' }] }, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }),
    [key('Revision 2', 'case')]: () => ({ items: [{ id: 'PR2-1', dispute: false, severity: '', likelihood: '', reason: 'BUILDER-WHY' }] }), [key('Revision 2', 'arbiter')]: () => ({ items: [] }) })
  assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'PR2-1'); assert.match(result.open_findings.join('\n'), /revision 2 PR2-1: rename x.*open when the run paused/)
})
test('a review round re-routes an accepted dispute and writes it up', async () => {
  const { result } = await run(round1, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...dispute('high', 'remote', 'BUILDER-WHY', 'Revision 1', 'PR1-1'), ...verdict(true, 'a', 'Revision 1', 'PR1-1') })
  assert.equal(result.status, 'done'); assert.match(result.rerouted[0], /revision 1 PR1-1/); assert.equal(result.outcome['PR1-1'], 'reply')
  assert.equal('held' in result, false)
})
test('no breaker, park, carry or surface remains', () => { assert.doesNotMatch(SCRIPT.split('\n').filter(l => !/RP\.(parked|surfaced)/.test(l)).join('\n'), /breaker|'park'|'carry'|'surface'|surfaced|parked/) })
test('parked, surfaced and carried are not in the result', async () => {
  const { result } = await run(start)
  for (const k of ['parked', 'surfaced', 'carried']) assert.ok(!(k in result), k)
})

const importantInTwo = { [key(S2, 'review')]: () => ({ spec_verdict: 'fail', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ id: 'T2-1', text: 'rejected code', case: 'users lose drafts' })], polish: [], pr_notes: [] }) }

test('a failed result shows the task in hand with its review and keeps its open findings', async () => {
  for (const fail of [{ [key(S2, 'fix r1')]: () => { throw new Error('usage limit reached') } }, { [key(S2, 'fix r1')]: () => null }, { [key(S2, 're-review r1')]: () => null }]) {
    const { result } = await run(start, { ...importantInTwo, ...fail })
    assert.equal(result.status, 'failed')
    assert.equal(result.tasks[1].state, 'in progress')
    assert.match(result.tasks[1].review, /fail, Needs fixes; 1 finding\(s\) open/)
    assert.match(result.open_findings.join('\n'), /T2 T2-1: rejected code.*users lose drafts.*open when the run failed/)
  }
})

test('a task that fails before its review is shown as not reviewed', async () => {
  const { result } = await run(start, { [key(S2, 'review')]: () => null })
  assert.equal(result.tasks[1].review, 'not reviewed yet')
})

test('the re-planner is told an in-progress task has not passed review', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned })
  assert.match(prompt(key('Plan', 'plan')), /has not passed review/)
})

test('the reviewer of a revised task is told it is a revision and to use cannot_verify', async () => {
  const { prompt } = await run(replanArgs, { plan: replanned })
  assert.match(prompt(key(RS1, 'review')), /being revised \(flag changes\)/)
  assert.match(prompt(key(RS1, 'review')), /already on the branch before Base[\s\S]*cannot_verify/)
  assert.doesNotMatch(prompt(key(RS2, 'review')), /being revised/)
})

test('the final review runs on Opus at xhigh and must trace what a change removes', async () => {
  const { calls, prompt } = await run(start)
  const fr = calls.find(c => c.key === key('Final review', 'review'))
  assert.equal(fr.opts.model, 'opus')
  assert.equal(fr.opts.effort, 'xhigh')
  const trace = /Before you judge a finding low or remote, or call it harmless, and for anything the change removes, moves or recreates \(a file, a directory, a worktree, saved state\), trace what later reads or relies on it, in this change and in the code around it\. Ask what breaks because it is gone, not only whether anything is lost\./
  assert.match(prompt(key('Final review', 'review')), trace)
  for (const k of [key(S1, 'review'), key(S1, 'implement')]) assert.doesNotMatch(prompt(k), trace)
  assert.notEqual(calls.find(c => c.key === key(S1, 'review')).opts.effort, 'xhigh')
})

test('an implementer is told to leave the tree clean when it escalates', async () => {
  const { prompt } = await run(start)
  assert.match(prompt(key(S1, 'implement')), /leave the working tree clean/)
})

const FOOTER = /\n---\nWritten by agents with \[dev-work\]\(https:\/\/github\.com\/sebmartin\/dev-work\)\.$/

test('the PR description always ends with the dev-work footer, added by the script', async () => {
  const { result, prompt } = await run(start)
  assert.match(result.pr_body, FOOTER)
  assert.match(prompt(key('Write-up', 'write-up')), /one is added for you/)
})

test('a review round that rewrites the description gets the footer too, and one that does not returns none', async () => {
  const rewrites = { [key('Revision 1', 'write-up')]: () => ({ replies: [{ id: 'PR1-1', reply: 'Fixed in abc1234: renamed.' }], pr_body: 'NEW-BODY' }) }
  assert.match((await run(round1, rewrites)).result.pr_body, FOOTER)
  assert.equal((await run(round1)).result.pr_body, '')
})

test('a review round that keeps the footer it was given still ends with exactly one', async () => {
  const keeps = { [key('Revision 1', 'write-up')]: () => ({ replies: [{ id: 'PR1-1', reply: 'Fixed in abc1234: renamed.' }], pr_body: 'NEW-BODY\n\n---\nWritten by agents with [dev-work](https://github.com/sebmartin/dev-work).\n' }) }
  const body = (await run(round1, keeps)).result.pr_body
  assert.match(body, FOOTER)
  assert.equal(body.split('Written by agents with').length, 2)
  assert.match(body, /^NEW-BODY\n\n---\n/)
  // A description edited on GitHub comes back with CRLF; a reworded link or a missing period is still a footer.
  const crlf = { [key('Revision 1', 'write-up')]: () => ({ replies: [], pr_body: 'NEW-BODY\r\n\r\n---\r\nWritten by agents with [dev-work](https://example.org/x)\r\n' }) }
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
  assert.match(prompt(key('Revision 1', 'write-up')), /without the footer at its end/)
})

test('round replies are asked to start with what happened', async () => {
  const { prompt } = await run(round1)
  assert.match(prompt(key('Revision 1', 'write-up')), /Fixed in <short commit id>/)
  assert.match(prompt(key('Revision 1', 'write-up')), /Not changed:/)
})

const keptPlan = tasks => () => ({ overview: 'OVERVIEW', global_constraints: 'GC', review_focus: 'RF', assumptions: [], follow_ups: [], tasks })

test('a task marked kept that the earlier run did not finish is built', async () => {
  const { result, calls, prompt } = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'still right', from: 1 },
    { n: 2, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'looks fine', from: 2 }]) })
  assert.deepEqual(built(calls), ['Build step 1/1: two'])
  assert.deepEqual(result.replan_counts, { kept: 1, revised: 0, new: 1, dropped: 0 })
  assert.match(prompt(key('Final review', 'review')), /does not record task 2 as done/)
  const inProgress = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 1, title: 'one', state: 'in progress' }] } }
  const r2 = await run(inProgress, { plan: keptPlan([{ n: 1, title: 'one', text: 'T', disposition: 'kept', reason: 'r', from: 1 }]) })
  assert.deepEqual(built(r2.calls), ['Build step 1/1: one'])
  assert.match(r2.prompt(key('Build step 1/1: one', 'implement')), /change what is on the branch/)
  assert.match(r2.prompt(key('Build step 1/1: one', 'review')), /being revised/)
  // Not started in the earlier run: nothing is on the branch, so no revision note reaches the implementer or reviewer.
  assert.doesNotMatch(prompt(key('Build step 1/1: two', 'implement')), /change what is on the branch|at least partly built/)
  assert.doesNotMatch(prompt(key('Build step 1/1: two', 'review')), /being revised|already on the branch before Base/)
  const noted = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 1, title: 'one', state: 'done' }, { task: 2, title: 'two', state: 'not started' }] } }
  const r3 = await run(noted, { plan: keptPlan([{ n: 1, title: 'two', text: 'T', disposition: 'kept', reason: 'r', from: 2 }]) })
  assert.doesNotMatch(r3.prompt(key('Build step 1/1: two', 'implement')), /change what is on the branch/)
  assert.doesNotMatch(r3.prompt(key('Build step 1/1: two', 'review')), /being revised/)
})

test('a kept task is matched to the earlier run by from, not by its new number', async () => {
  // The earlier run finished task 1 only. The re-planner renumbers: new task 1 says it comes from old task 2, which never ran.
  const renumbered = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'r', from: 2 },
    { n: 2, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r', from: 1 }]) })
  assert.deepEqual(built(renumbered.calls), ['Build step 1/1: two'])
  // A kept task with no from at all is built, and its reason says why.
  const noFrom = await run(replanArgs, { plan: keptPlan([{ n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r' }]) })
  assert.deepEqual(built(noFrom.calls), ['Build step 1/1: one'])
  assert.match(noFrom.prompt(key('Final review', 'review')), /names no earlier task in from/)
  // Two kept tasks can't both claim the same finished task: the second is built.
  const dup = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'r', from: 1 },
    { n: 2, title: 'one again', text: 'TASK ONE AGAIN', disposition: 'kept', reason: 'r', from: 1 }]) })
  assert.deepEqual(built(dup.calls), ['Build step 1/1: one again'])
})

test('a task kept by an earlier re-plan can be kept again through from', async () => {
  const second = { ...replanArgs, replan: { ...replanArgs.replan, tasks: [{ task: 2, title: 'two', state: 'kept', reason: 'still right' }] } }
  const { calls } = await run(second, { plan: keptPlan([{ n: 1, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'r', from: 2 }]) })
  assert.deepEqual(built(calls), [])
})

test('the re-plan schema requires from on no task', async () => {
  const { calls } = await run(replanArgs, { plan: replanned })
  const items = calls.find(c => c.key === key('Plan', 'plan')).opts.schema.properties.tasks.items
  assert.ok(!items.required.includes('from'))
  assert.ok(items.properties.from)
})

test('a re-plan from the saved plan alone still accepts kept from the planner', async () => {
  const { calls } = await run({ ...start, files: replanFiles, replan: { source: 'saved-plan', tasks: [], rulings: [], backlog: [], open_findings: [], head: sha('d') } }, { plan: replanned })
  assert.deepEqual(built(calls), [RS1, RS2])
})

test('a failure during the final fix keeps the findings it was fixing', async () => {
  const finalFindings = { 'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1', text: 'broken thing' })], polish: [], pr_notes: [] }) }
  for (const fail of [{ [key('Final review', 'fix')]: () => { throw new Error('usage limit reached') } }, { [key('Final review', 'fix')]: () => null }, { [key('Final review', 're-review')]: () => null }]) {
    const { result } = await run(start, { ...finalFindings, ...fail })
    assert.equal(result.status, 'failed')
    assert.match(result.open_findings.join('\n'), /final F-1: broken thing.*open when the run failed/)
  }
})

test("a failure during a review round's fix loop keeps the feedback it was fixing", async () => {
  for (const fail of [{ [key('Revision 1', 'fix r1')]: () => { throw new Error('usage limit reached') } }, { [key('Revision 1', 'fix r1')]: () => null }, { [key('Revision 1', 're-review r1')]: () => null }]) {
    const { result } = await run(round1, fail)
    assert.equal(result.status, 'failed')
    assert.match(result.open_findings.join('\n'), /revision 1 PR1-1: rename x.*open when the run failed/)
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
  const two = { ...start, files: revisionFiles, feedback: [{ id: 'PR1-1', text: 'a' }, { id: 'PR1-2', text: 'b' }], revision: 1, head: sha('d') }
  const { result } = await run(two, { [key('Revision 1', 'write-up')]: () => ({ replies: [], pr_body: 'NEW' }) })
  assert.equal(result.report, '- Revision 1: ddddddd..ccccccc. Threads: 2 changed\n- Description: updated')
})
test('a paused build reports the build step it stopped at out of the steps built', async () => {
  const { result } = await run(start, { [key(S2, 'implement')]: blocked,
    [key(S2, 'rule a1')]: () => ({ answer: '', escalate: false, rulings: ['Ruling: R2; why: w; cost if wrong: c'], question: asking }) })
  assert.equal(result.report, '- Build paused at build step 2 of 2, eeeeeee..bbbbbbb')
})
test('a paused re-plan counts only the steps it builds', async () => {
  const { result } = await run(replanArgs, { plan: replanned, [key(RS2, 'implement')]: blocked,
    [key(RS2, 'rule a1')]: () => ({ answer: '', escalate: false, rulings: [], question: asking }) })
  assert.match(result.report, /^- Build paused at build step 2 of 2, /)
  assert.equal(result.at, 'task 3')
})
test('a pause at pre-flight keeps its wording', async () => {
  const { result } = await run(start, { 'pre-flight': () => ({ scan: [], task_models: [], rulings: [], question: asking }) })
  assert.match(result.report, /^- Build paused at pre-flight, /)
})
test('a paused revision is at revision <R> and reports without repeating it', async () => {
  const rd = { ...round1, feedback: [{ id: 'PR2-1', text: 'rename x' }], revision: 2 }
  const { result } = await run(rd, { 're-review': () => ({ results: [], new_findings: [], out_of_scope: [] }), ...held1('Revision 2') })
  assert.equal(result.status, 'paused'); assert.equal(result.at, 'revision 2'); assert.equal(result.revision, 2)
  assert.match(result.report, /^- Revision 2 paused, fffffff\.\./)
})
test('a revision takes revision in its args and returns it', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]))
  assert.equal(result.revision, 2); assert.ok(!('round' in result))
  assert.equal(result.report, '- Revision 2: ddddddd..ccccccc. Threads: 1 changed')
  assert.match(result.replies[0].reply, /<!-- dev-work:develop revision=2 status=pending_review answer=change -->$/)
})
test('a failed revision reports its agent once', async () => {
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'polish', text: 'r', path: 'a.js', start_line: 3, line: 3, replacement: 'x' }]),
    { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-1', accept: true, reason: 'ok' }], head_sha: sha('f'), test_command: 't' }), [key('Revision 2', 'polish check')]: () => null })
  assert.equal(result.stage, 'Revision 2, polish check'); assert.match(result.report, /^- Revision 2 failed at polish check, /)
})
test('no prompt in a revision calls it a review round', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'raised', text: 'r' }]))
  for (const c of calls) assert.doesNotMatch(c.prompt, /review round/i, c.key)
  assert.match(calls.find(c => c.name === 're-review r1').prompt, /Revision 2 on the pull request/)
})
test('a failed build reports its stage, range and error', async () => {
  const { result } = await run(start, { [key(S1, 'review')]: () => { throw new Error('usage limit reached') } })
  assert.match(result.report, /^- Build failed at Build step 1\/2: one, review, eeeeeee\.\.[0-9a-f]{7}: usage limit reached$/)
})
test('a re-plan\'s report counts kept tasks as built and leaves dropped ones out', async () => {
  const { result } = await run(replanArgs, { plan: replanned })
  assert.match(result.report, /^- Build: done, eeeeeee\.\.[0-9a-f]{7}\. Tasks: 3 of 3$/m)
})

test('a task finding is routed by the design\'s robustness level', async () => {
  const one = { [key(S1, 'review')]: () => ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F({ severity: 'medium', likelihood: 'remote' })], polish: [], pr_notes: [] }) }
  const prod = await run(start, one); assert.ok(prod.calls.some(c => c.key === key(S1, 'raised')))
  const personal = await run({ ...start, robustness: 'personal' }, one)
  assert.ok(!personal.calls.some(c => c.phase === S1 && !['implement', 'review'].includes(c.name))); assert.equal(personal.result.backlog.length, 1)
  const proto = await run({ ...start, robustness: 'prototype' }, one)
  assert.equal(proto.result.dropped.length, 1); assert.equal(proto.result.backlog.length, 0)
})
test('a blocked finding goes to the fix loop and is re-reviewed; a raised one is fixed or declined without re-review', async () => {
  const { calls } = await run(start, { review: (p, k) => k === key(S1, 'review') ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F(), F({ id: 'T1-2', severity: 'low', likelihood: 'likely' })], polish: [], pr_notes: [] }) : defaultsReview() })
  const fix = calls.find(c => c.key === key(S1, 'fix r1')); assert.match(fix.prompt, /T1-1/); assert.match(fix.prompt, /T1-2/)
  const rr = calls.find(c => c.key === key(S1, 're-review r1')); assert.match(rr.prompt, /T1-1/); assert.doesNotMatch(rr.prompt, /T1-2/)
})
test('no reviewer schema has a fix field, Critical, Minor, must_fix or plan_mandated', async () => {
  const { calls } = await run(start)
  for (const c of calls) assert.doesNotMatch(JSON.stringify(c.opts.schema || {}), /"fix"|Critical|Minor|must_fix|plan_mandated|"declined"/, c.key)
})
test('the task reviewer and re-reviewer get the plan\'s Review Focus and Global Constraints, and the reviewers the test-weakening paragraph', async () => {
  const { prompt } = await run(start, { review: (p, k) => k === key(S1, 'review') ? ({ spec_verdict: 'pass', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F()], polish: [], pr_notes: [] }) : defaultsReview() })
  for (const k of [key(S1, 'review'), key(S1, 're-review r1')]) { assert.match(prompt(k), /RF/); assert.match(prompt(k), /GC/) }
  for (const k of [key(S1, 'review'), key('Final review', 'review')]) assert.ok(prompt(k).includes('Test weakening. A change that weakens an existing test is a blocking finding'))
  assert.doesNotMatch(prompt(key(S1, 'review')), /never Minor/)
})
test('the planner writes Review Focus by the robustness level', async () => {
  const { prompt } = await run({ ...start, robustness: 'prototype' })
  assert.match(prompt(key('Plan', 'plan')), /robustness level is prototype/); assert.match(prompt(key('Plan', 'plan')), /none beyond the main path/)
})
test('there is no deferral check, and the write-up sees only reviewer-facing items', async () => {
  const { calls, prompt } = await run(start)
  assert.ok(!calls.some(c => /deferral/.test(c.name)))
  assert.doesNotMatch(prompt(key('Write-up', 'write-up')), /Deferred minor findings|Set aside by the final review/)
})
test('a stale PR text note from a reviewer reaches the write-up and never pauses or blocks', async () => {
  const { result, prompt } = await run(start, { 'final-review': () => ({ summary: 'S', ready: 'Yes', findings: [], polish: [], pr_notes: ['The description still says v1.'] }) })
  assert.equal(result.status, 'done'); assert.match(prompt(key('Write-up', 'write-up')), /The description still says v1\./)
})
test('implementers are told never to open a pull request', async () => {
  const { prompt } = await run(start); assert.match(prompt(key(S1, 'implement')), /Never open a pull request/)
})
test('a gap the verifier confirms becomes a blocked completeness finding', async () => {
  const { prompt } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), cannot_verify: ['flag is read'] }), [key(S1, 'verify')]: () => ({ gaps: [F({ id: 'T1-G1', kind: 'completeness', severity: 'medium', likelihood: 'likely', text: 'cli.js:9 never reads the flag', case: 'the requirement as the task states it' })] }) })
  assert.match(prompt(key(S1, 'fix r1')), /- T1-G1 \(blocked · completeness · medium, likely\): cli\.js:9 never reads the flag Case: the requirement as the task states it/)
})
test('a raised finding from a re-review is given to one more implementer call, not re-reviewed', async () => {
  const { calls } = await run(start, { ...oneFinding,
    're-review': () => ({ results: [{ id: 'T1-1', addressed: true, evidence: 'x.js:1' }], new_findings: [], out_of_scope: [F({ id: 'T1-R1-1', severity: 'low', likelihood: 'likely', text: 'y.js:2 log typo' })] }) })
  const keys = calls.map(c => c.key)
  assert.ok(keys.indexOf(key(S1, 'raised')) > keys.indexOf(key(S1, 're-review r1')))
  assert.match(calls.find(c => c.key === key(S1, 'raised')).prompt, /decline it with a reason in your report; these are not re-reviewed:\n- T1-R1-1 \(raised/)
  assert.ok(!keys.includes(key(S1, 're-review r2')))
})
test('polish reaches the implementer with its exact replacement text', async () => {
  const { prompt } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), polish: [{ file: 'a.js', line: 3, text: 'const total = 0' }] }) })
  assert.match(prompt(key(S1, 'raised')), /a\.js:3[\s\S]*const total = 0/)
})
test('a polish replacement holding backticks is fenced past them', async () => {
  const { prompt } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), polish: [{ file: 'a.md', line: 1, text: 'use ```js here' }] }) })
  assert.ok(prompt(key(S1, 'raised')).includes('````\nuse ```js here\n````'))
})

test('a blocked finding the round re-review raises cannot leave the loop on a reply from the fixer', async () => {
  let n = 0
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    [key('Revision 2', 'fix r2')]: () => ({ ...fixDone(), items: [{ id: 'PR2R1-1', answer: 'reply', reason: 'not a problem' }] }),
    're-review': () => ({ results: [{ id: 'PR2-1', addressed: true, evidence: 'x.js:1' }, { id: 'PR2R1-1', addressed: true, evidence: 'x.js:2' }], new_findings: n++ ? [] : [F({ id: 'PR2R1-1', text: 'regression' })], out_of_scope: [] }),
    [key('Revision 2', 'case')]: () => ({ items: [] }), [key('Revision 2', 'arbiter')]: () => ({ items: [] }) })
  const keys = calls.map(c => c.key)
  assert.ok(keys.includes(key('Revision 2', 're-review r2')), 'the finding is re-reviewed after the reply')
  assert.equal(result.status, 'done', JSON.stringify(result).slice(0, 300))
  assert.match(calls.find(c => c.key === key('Revision 2', 'fix r2')).prompt, /came from a re-review of your own changes/)
})
test('a blocked finding the round re-review raised and nobody fixed goes to the arbiter at the cap', async () => {
  const { calls, result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    're-review': () => ({ results: [{ id: 'PR2-1', addressed: true, evidence: 'x.js:1' }, { id: 'PR2R1-1', addressed: false, evidence: '' }], new_findings: [F({ id: 'PR2R1-1', text: 'regression' })], out_of_scope: [] }),
    [key('Revision 2', 'case')]: () => ({ items: [{ id: 'PR2R1-1', dispute: false, severity: '', likelihood: '', reason: 'stuck' }] }), [key('Revision 2', 'arbiter')]: () => ({ items: [] }) })
  assert.ok(calls.some(c => c.key === key('Revision 2', 'case'))); assert.equal(result.status, 'paused'); assert.equal(result.held[0].id, 'PR2R1-1')
})
test("a user's edit item is applied as asked, with no test-first rule", async () => {
  const { prompt, result } = await run(round([{ id: 'PR2-1', disposition: 'edit', text: 'reword this comment' }]))
  const p = prompt(key('Revision 2', 'fix r1'))
  assert.match(p, /Edits the User Asked For/); assert.match(p, /reword this comment/)
  assert.doesNotMatch(p, /write a test that reproduces the failure/); assert.doesNotMatch(p, /Blocked Threads/)
  assert.equal(result.outcome['PR2-1'], 'change')
})

test('an undisputed held finding is not said to have been checked, and offers no builder case to accept', async () => {
  const { result } = await run(start, { ...stuck, ...held1(S1) })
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
  assert.match(prompt(key('Write-up', 'write-up')), /before the re-plan: round 1 T1-1 .*Builder: B\. Arbiter: A\./)
  assert.match(result.rerouted.join('\n'), /before the re-plan: round 1 T1-1/)
})

test('a re-plan of a run saved before dispositions reads its parked, surfaced, deferred, declined and follow_ups fields', async () => {
  const old = { source: 'paused', tasks: [], rulings: [], parked: ['OLD-PARKED'], surfaced: ['OLD-SURFACED'], deferred: ['OLD-DEFERRED'], declined: ['OLD-DECLINED'], follow_ups: ['OLD-FOLLOW'], head: sha('d') }
  const { prompt } = await run({ ...start, files: replanFiles, replan: old }, { plan: replanned })
  for (const x of ['Open when the run ended:\n- OLD-PARKED\n- OLD-SURFACED', 'Backlog:\n- OLD-DEFERRED\n- OLD-DECLINED\n- OLD-FOLLOW']) assert.ok(prompt(key('Plan', 'plan')).includes(x), x)
})
test('a gap the verifier confirms is routed from the values it judged, at the design\'s level', async () => {
  const one = { [key(S1, 'review')]: () => ({ ...defaultsReview(), cannot_verify: ['odd input handled'] }) }
  const gap = over => ({ [key(S1, 'verify')]: () => ({ gaps: [F({ id: 'T1-G1', kind: 'completeness', severity: 'low', likelihood: 'remote', text: 'cli.js:9 odd input', case: 'c', ...over })] }) })
  const proto = await run({ ...start, robustness: 'prototype' }, { ...one, ...gap({}) })
  assert.ok(!proto.calls.some(c => c.key === key(S1, 'fix r1')))
  assert.match(proto.prompt(key(S1, 'verify')), /never a fix/)
})

test('a start runs its agents under Plan, one heading per build step, Final review and Write-up', async () => {
  const { calls } = await run(start)
  assert.deepEqual(calls.map(c => [c.phase, c.name]), [['Plan', 'plan'], ['Plan', 'pre-flight'], [S1, 'implement'], [S1, 'review'],
    [S2, 'implement'], [S2, 'review'], ['Final review', 'review'], ['Write-up', 'write-up']])
  assert.ok(!calls.some(c => c.phase === 'Tasks'))
})
test('meta lists exactly Plan, Final review and Write-up and is still a pure literal', () => {
  const text = readFileSync(new URL('../workflows/execute.js', import.meta.url), 'utf8').match(/^export const meta = (\{[\s\S]*?\n\})\n/m)[1]
  // Evaluated in an empty context, so anything but a literal throws; the JSON round trip makes it this realm's data.
  const meta = JSON.parse(JSON.stringify(vm.runInNewContext(`(${text})`, Object.create(null))))
  assert.deepEqual(meta.phases.map(p => p.title), ['Plan', 'Final review', 'Write-up'])
})
test('a step names its retries, ruler answers and final question', async () => {
  const again = () => ({ answer: 'try again', escalate: false, rulings: [] })
  const { calls } = await run(start, { implement: blocked, [key(S1, 'rule a1')]: again, [key(S1, 'rule a2')]: again, [key(S1, 'ask')]: () => ({ rulings: [] }) })
  assert.deepEqual(calls.filter(c => c.phase === S1).map(c => c.name), ['implement', 'rule a1', 'implement a2', 'rule a2', 'implement a3', 'ask'])
})
test('a step names its verify, fix-loop, case and arbiter agents', async () => {
  const { calls } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), cannot_verify: ['x'], findings: [F()] }),
    're-review': () => ({ results: [{ id: 'T1-1', addressed: false, evidence: '' }], new_findings: [], out_of_scope: [] }),
    ...dispute('low', 'remote', 'WHY', S1), ...verdict(false, 'no', S1) })
  assert.deepEqual(calls.filter(c => c.phase === S1).map(c => c.name),
    ['implement', 'review', 'verify', ...[1, 2, 3, 4, 5].flatMap(k => [`fix r${k}`, `re-review r${k}`]), 'case', 'arbiter'])
})
test('the final review names its agents review, fix, re-review, raised, case and arbiter', async () => {
  const { calls } = await run(start, {
    'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1' })], polish: [], pr_notes: [] }),
    [key('Final review', 're-review')]: () => ({ results: [{ id: 'F-1', addressed: false, evidence: '' }], new_findings: [F({ id: 'F-R-1', severity: 'low', likelihood: 'likely' })], out_of_scope: [] }),
    ...dispute('low', 'remote', 'WHY', 'Final review', 'F-1'), ...verdict(false, 'no', 'Final review', 'F-1') })
  assert.deepEqual(calls.filter(c => c.phase === 'Final review').map(c => c.name), ['review', 'fix', 're-review', 'raised', 'case', 'arbiter'])
})
test('a run answering feedback starts every agent under Revision <R>', async () => {
  const { calls } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'polish', text: 'rename', path: 'a.js', start_line: 3, line: 3, replacement: 'const total = 0' }]), {
    [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-2', accept: true, reason: 'clearer' }], head_sha: sha('f'), test_command: 'node --test' }),
    [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-const n = 0\n+const total = 0\n', test_exit: 0, images: [{ id: 'PR2-2', text: 'const total = 0' }] }) })
  assert.ok(calls.every(c => c.phase === 'Revision 2'))
  assert.deepEqual(calls.map(c => c.name), ['polish', 'polish check', 'fix r1', 're-review r1', 'write-up'])
})
test('a re-plan numbers the built tasks from 1 with no gaps', async () => {
  const { calls } = await run(replanArgs, { plan: replanned })
  assert.deepEqual([...new Set(calls.map(c => c.phase))], ['Plan', 'Build step 1/2: two', 'Build step 2/2: three', 'Final review', 'Write-up'])
})
test('a task marked kept that the run builds anyway is a counted step', async () => {
  const { calls } = await run(replanArgs, { plan: keptPlan([
    { n: 1, title: 'one', text: 'TASK ONE', disposition: 'kept', reason: 'still right', from: 1 },
    { n: 2, title: 'two', text: 'TASK TWO', disposition: 'kept', reason: 'looks fine', from: 2 }]) })
  assert.deepEqual([...new Set(calls.map(c => c.phase))], ['Plan', 'Build step 1/1: two', 'Final review', 'Write-up'])
})
test('every failure names its heading and agent', async () => {
  const finalF = { 'final-review': () => ({ summary: 's', ready: 'No', findings: [F({ id: 'F-1' })], polish: [], pr_notes: [] }) }
  for (const [over, want, args = start] of [
    [{ plan: () => null }, 'Plan, plan'], [{ 'pre-flight': () => null }, 'Plan, pre-flight'],
    [{ [key(S2, 'implement')]: () => null }, `${S2}, implement`], [{ [key(S2, 'review')]: () => null }, `${S2}, review`],
    [{ ...oneFinding, [key(S1, 'fix r1')]: () => null }, `${S1}, fix r1`], [{ ...oneFinding, [key(S1, 're-review r1')]: () => null }, `${S1}, re-review r1`],
    [{ ...finalF, [key('Final review', 'fix')]: () => null }, 'Final review, fix'], [{ 'write-up': () => null }, 'Write-up, write-up'],
    [{ [key(S2, 'implement')]: () => { throw new Error('usage limit reached') } }, `${S2}, implement`],
    [{ ...oneFinding, [key(S1, 'fix r1')]: () => { throw new Error('x') } }, `${S1}, fix r1`],
    [{ plan: replanned, [key('Build step 1/2: two', 'review')]: () => null }, 'Build step 1/2: two (task 2), review', replanArgs],
    [{ [key(S1, 'review')]: () => ({ ...defaultsReview(), cannot_verify: ['x'] }), verify: () => null }, `${S1}, verify`],
    [{ implement: blocked, [key(S1, 'rule a1')]: () => null }, `${S1}, rule a1`],
  ]) assert.equal((await run(args, over)).result.stage, want)
})

const labelled = (label, title = 'one') => () => ({ ...defaults.plan(), tasks: [{ n: 1, title, label, text: 'TASK ONE' }, { n: 2, title: 'two', label: 'second thing', text: 'TASK TWO' }] })
const headOf = async (label, title) => { const { calls, result } = await run(start, { plan: labelled(label, title) }); return { h: calls[2].phase, result } }
test('the planner is asked for a label and its schema carries one', async () => {
  const { calls } = await run(start); const p = calls.find(c => c.name === 'plan')
  assert.match(p.prompt, /label/); assert.match(p.prompt, /two to four words/)
  assert.ok(p.opts.schema.properties.tasks.items.required.includes('label'))
  const rp = (await run(replanArgs, { plan: replanned })).calls.find(c => c.name === 'plan')
  assert.ok(rp.opts.schema.properties.tasks.items.required.includes('label'))
})
test('a planner label reaches the heading', async () => {
  assert.equal((await headOf('data layer')).h, 'Build step 1/2: data layer')
  assert.equal((await headOf('Task 3')).h, 'Build step 1/2: Task 3')
})
test('a bad label still gives a sensible heading and the same run', async () => {
  const good = await headOf('data layer')
  for (const [label, want, title] of [
    ['', 'Build step 1/2: one'], ['   ', 'Build step 1/2: one'], ['!!! ---', 'Build step 1/2: one'],
    ['data\nlayer\r\n', 'Build step 1/2: data layer'], ['a\u0007b', 'Build step 1/2: ab'], ['db, cache: (fast)', 'Build step 1/2: db cache fast'],
    ['alpha beta gamma delta epsilon zeta eta theta', 'Build step 1/2: alpha beta gamma delta epsilon zeta eta…'],
    ['x'.repeat(50), `Build step 1/2: ${'x'.repeat(39)}…`],
    [42, 'Build step 1/2: one'], [null, 'Build step 1/2: one'], [{ a: 1 }, 'Build step 1/2: one'], ['​​', 'Build step 1/2: one'],
    ['', 'Build step 1/2: one two', 'one: two'], ['', 'Build step 1/2', '???'],
  ]) {
    const { h, result } = await headOf(label, title)
    assert.equal(h, want, JSON.stringify(label)); assert.equal(result.status, 'done')
    assert.deepEqual(result.tasks.map(t => t.state), good.result.tasks.map(t => t.state))
  }
})
test('a cut never splits a character', async () => {
  const { h } = await headOf('a' + '😀'.repeat(45)); const label = h.slice('Build step 1/2: '.length)
  assert.equal([...label].length, 40); assert.ok(label.endsWith('…')); assert.doesNotMatch(label, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
})

const refused = async (args, re) => { const { result, calls } = await run(args)
  assert.equal(calls.length, 0); assert.equal(result.status, 'failed'); assert.equal(result.stage, 'arguments'); assert.match(result.error, re) }
test('each run kind refuses to start without its required files', async () => {
  await refused({ ...start, files: { pr_template: file('pr_template') } }, /^files\.design\b/)
  await refused({ ...start, files: { design: file('design') } }, /^files\.pr_template\b/)
  await refused({ ...replanArgs, files: { design: file('design'), previous_plan: file('previous_plan') } }, /^files\.pr_template\b/)
  await refused({ ...replanArgs, files: { design: file('design'), pr_template: file('pr_template') } }, /^files\.previous_plan\b/)
  await refused({ ...round1, files: { design: file('design') } }, /^files\.pr_body\b/)
  await refused({ ...start, files: undefined }, /^files\b/)
  assert.equal((await run(round1)).result.status, 'done')                 // a revision needs no template
  assert.notEqual((await run({ ...replanArgs, files: { design: file('design'), pr_template: file('pr_template'), previous_plan: file('previous_plan') } }, { plan: replanned })).result.stage, 'arguments') // decision is optional
})
test('a file entry with a path other than its fixed name is refused', async () => {
  for (const path of ['design.md', './.dev-work/design.md', '.dev-work/design.MD', '/w/.dev-work/design.md', undefined])
    await refused({ ...start, files: { ...start.files, design: { path, hash: H.design } } }, /^files\.design\.path\b/)
  await refused({ ...start, files: { ...start.files, pr_template: { path: PATHS.previous_plan, hash: H.pr_template } } }, /^files\.pr_template\.path\b/)
})
test('a hash that is not 40 or 64 lowercase hex characters is refused', async () => {
  for (const hash of [sha('A'), sha('1').slice(1), `${sha('1')}1`, '1'.repeat(63), `${sha('1')}\n`, '', undefined, 123])
    await refused({ ...start, files: { ...start.files, design: { path: PATHS.design, hash } } }, /^files\.design\.hash\b/)
  assert.equal((await run({ ...start, files: { ...start.files, design: file('design', '1'.repeat(64)) } })).result.status, 'done')
})
test('an unknown or empty file entry is refused', async () => {
  await refused({ ...start, files: { ...start.files, notes: { path: '.dev-work/notes.md', hash: H.design } } }, /^files\.notes\b/)
  await refused({ ...start, files: { ...start.files, design: null } }, /^files\.design\b/)
})
test('robustness must be one of the three levels, with no default', async () => {
  for (const robustness of [undefined, '', 'Production', 'enterprise', ' production']) await refused({ ...start, robustness }, /^robustness\b/)
})
test('findings are routed by the robustness argument, not by the design text', async () => {
  const one = { [key(S1, 'review')]: () => ({ ...defaultsReview(), quality_verdict: 'Needs fixes', findings: [F({ severity: 'medium', likelihood: 'remote' })] }) }
  const { result } = await run({ ...start, robustness: 'prototype', design: 'Robustness: personal\n\nD' }, one)
  assert.equal(result.dropped.length, 1); assert.equal(result.backlog.length, 0)
})

// ---- Pointers to the relayed files ----
const polishItem = { id: 'PR2-3', disposition: 'polish', text: 'p', path: 'a.js', line: 3, replacement: 'z' }
const busyBuild = { [key(S1, 'review')]: () => ({ spec_verdict: 'fail', cannot_verify: [], quality_verdict: 'Needs fixes', findings: [F(), F({ id: 'T1-2', severity: 'low', likelihood: 'likely' })], polish: [{ file: 'a.js', line: 3, text: 'z' }], pr_notes: [] }),
  [key('Final review', 'review')]: () => ({ summary: 'S', ready: 'No', findings: [F({ id: 'F-1' }), F({ id: 'F-2', severity: 'low', likelihood: 'likely' })], polish: [], pr_notes: [] }),
  're-review': (p, k) => ({ ...defaults['re-review'](p), out_of_scope: k.startsWith('Final review') ? [F({ id: 'F-R-1', severity: 'low', likelihood: 'likely' })] : [] }) }
const busyRevision = { args: round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'raised', text: 'r' }, polishItem]),
  overrides: { [key('Revision 2', 'polish')]: () => ({ decisions: [{ id: 'PR2-3', accept: true, reason: 'clearer' }], head_sha: sha('f'), test_command: 'node --test' }),
    [key('Revision 2', 'polish check')]: () => ({ commits: 1, diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -3 +3 @@\n-const n = 0\n+z\n', test_exit: 0, images: [{ id: 'PR2-3', text: 'z' }] }) } }

test('no prompt holds the text of a relayed document', async () => {
  const legacy = { design: 'DESIGN-MARKER', pr_template: 'TEMPLATE-MARKER', inputs: [{ name: 'INPUT-MARKER', description: 'INPUT-MARKER' }], pr: 'PR-MARKER' }
  const runs = [await run({ ...start, ...legacy }, busyBuild), await run({ ...replanArgs, ...legacy, replan: { ...replanArgs.replan, plan: 'PLAN-MARKER', decision: 'DECISION-MARKER' } }, { plan: replanned }),
    await run({ ...busyRevision.args, ...legacy }, busyRevision.overrides), await run({ ...start, ...legacy }, { ...stuck, ...dispute('medium', 'remote'), ...verdict(true, 'a') })]
  for (const { calls } of runs) for (const c of calls) assert.doesNotMatch(c.prompt, /MARKER/, c.key)
  assert.doesNotMatch(SCRIPT, /\bA\.(design|pr_template|inputs|pr)\b|\bRP\.(plan|decision)\b/)
})

test("changing one file's hash changes exactly the prompts that point to it", async () => {
  for (const [name, args, over] of [['design', start, busyBuild], ['pr_template', start, busyBuild], ['previous_plan', replanArgs, { plan: replanned }],
    ['decision', replanArgs, { plan: replanned }], ['pr_body', busyRevision.args, busyRevision.overrides], ['design', busyRevision.args, busyRevision.overrides]]) {
    const a = await run(args, over), b = await run({ ...args, files: { ...args.files, [name]: file(name, sha('9')) } }, over)
    assert.deepEqual(b.calls.map(c => c.key), a.calls.map(c => c.key))
    let changed = 0
    a.calls.forEach((c, i) => { const points = c.prompt.includes(PATHS[name])
      assert.equal(c.prompt !== b.calls[i].prompt, points, `${name} ${c.key}`); if (points) { changed++; assert.ok(b.calls[i].prompt.includes(sha('9'))) } })
    assert.ok(changed > 0, name)
  }
})

test('the must-read agents read the whole design first, and the fixers consult it', async () => {
  const mustRead = /Read all of it before anything else/, consult = /Consult it as needed/
  const first = await run(start, busyBuild)
  for (const k of [key('Plan', 'plan'), key('Plan', 'pre-flight'), key('Final review', 'review'), key('Write-up', 'write-up')]) assert.match(lineWith(first.prompt(k), AT('design')), mustRead, k)
  const disputed = await run(start, { ...stuck, ...dispute('medium', 'remote'), ...verdict(true, 'a') })
  for (const k of [key(S1, 'case'), key(S1, 'arbiter')]) assert.match(lineWith(disputed.prompt(k), AT('design')), mustRead, k)
  for (const k of [key('Final review', 'raised'), key('Final review', 'fix')]) {
    const l = lineWith(first.prompt(k), AT('design')); assert.match(l, consult, k); assert.doesNotMatch(l, /Read all of it/, k)
  }
  const rev = await run(busyRevision.args, busyRevision.overrides)
  for (const k of [key('Revision 2', 'polish'), key('Revision 2', 'fix r1'), key('Revision 2', 're-review r1')]) {
    const l = lineWith(rev.prompt(k), AT('design')); assert.match(l, consult, k); assert.doesNotMatch(l, /Read all of it/, k)
  }
  const re = await run(replanArgs, { plan: replanned })
  for (const name of ['previous_plan', 'decision']) assert.match(lineWith(re.prompt(key('Plan', 'plan')), AT(name)), mustRead, name)
})

test("the implementer's first dispatch and the task reviewer get no pointer but the inputs sentence", async () => {
  const { prompt } = await run(start)
  const impl = prompt(key(S1, 'implement'))
  assert.equal(impl.split(PATHS.design).length, 2); assert.ok(impl.includes(INPUTS_LINE)); assert.doesNotMatch(impl, /Read all of it|Consult it as needed/)
  assert.doesNotMatch(prompt(key(S1, 'review')), /\.dev-work\//)
})

test('every prompt with the inputs sentence uses the fixed sentence', async () => {
  const { prompt } = await run(start); const r = await run(busyRevision.args, busyRevision.overrides)
  for (const p of [prompt(key('Plan', 'plan')), prompt(key(S1, 'implement')), r.prompt(key('Revision 2', 'fix r1'))]) assert.ok(p.includes(INPUTS_LINE))
})

test("every prompt given the description's path is told it is read-only and returns a new text", async () => {
  const { calls } = await run(busyRevision.args, busyRevision.overrides)
  const given = calls.filter(c => c.prompt.includes(PATHS.pr_body)); assert.ok(given.length >= 3)
  for (const c of given) { assert.match(c.prompt, /read-only copy of the description as it stands on GitHub/, c.key); assert.match(c.prompt, /return the full new text/, c.key) }
})

test('a revision on a pull request with an empty description runs', async () => {
  const { result } = await run({ ...round1, files: { ...round1.files, pr_body: file('pr_body', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391') } })
  assert.equal(result.status, 'done')
})

test("the re-reviewer returns pr_notes and never routes the pull request's text", async () => {
  const { calls } = await run(start, oneFinding); const rr = calls.find(c => c.key === key(S1, 're-review r1'))
  assert.ok(rr.opts.schema.required.includes('pr_notes'))
  assert.match(rr.prompt, /never a finding and never out_of_scope/); assert.ok(rr.prompt.includes("pr_notes: a note for each place the pull request's text"))
})
test("a re-reviewer's note on the description reaches the write-up in a build", async () => {
  const { result, prompt } = await run(start, { ...oneFinding, 're-review': p => ({ ...defaults['re-review'](p), pr_notes: ['RR-NOTE'] }) })
  assert.equal(result.status, 'done'); assert.match(prompt(key('Write-up', 'write-up')), /RR-NOTE/)
})
test('a revision whose fix made the description untrue finishes done with the corrected text', async () => {
  const { result, calls, prompt } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    're-review': p => ({ ...defaults['re-review'](p), pr_notes: ['The description says the flag defaults to on; the fix made it off.'] }),
    'revision-write-up': p => ({ ...defaults['revision-write-up'](p), pr_body: 'CORRECTED' }) })
  assert.equal(result.status, 'done'); assert.match(result.pr_body, /^CORRECTED/); assert.ok(!('question' in result))
  assert.ok(!calls.some(c => ['raised', 'case', 'arbiter'].includes(c.name))); assert.deepEqual(result.backlog, [])
  assert.match(prompt(key('Revision 2', 'write-up')), /the fix made it off/)
})

const raisedT = F({ id: 'T1-2', severity: 'low', likelihood: 'likely', text: 'y.js:2 typo' })
const answering = (...as) => p => ({ ...defaults.fix(p), raised_answers: as })
test('a task with blocked and raised findings records the raised one its fixer declined', async () => {
  const { result } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), findings: [F(), raisedT], polish: [{ file: 'a.js', line: 1, text: 'x' }] }),
    [key(S1, 'fix r1')]: answering({ id: 'T1-2', fixed: false, reason: 'out of scope' }, { id: 'T9-9', fixed: false, reason: 'x' }) })
  assert.deepEqual(result.declined_raised, [{ key: `${TAG}/T1-2`, id: 'T1-2', text: 'y.js:2 typo', reason: 'out of scope' }])
})
test('a task with raised findings only records a decline and a missing answer, not a fix', async () => {
  const two = [raisedT, F({ id: 'T1-3', severity: 'low', likelihood: 'likely', text: 'z.js:3 name' }), F({ id: 'T1-4', severity: 'low', likelihood: 'likely', text: 'w.js:4 log' })]
  const { result, prompt } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), findings: two }),
    [key(S1, 'raised')]: answering({ id: 'T1-2', fixed: true, reason: '' }, { id: 'T1-3', fixed: false, reason: 'wrong' }) })
  assert.match(prompt(key(S1, 'raised')), /Return in raised_answers one entry for each finding above that is not polish/)
  assert.deepEqual(result.declined_raised.map(d => [d.id, d.reason]), [['T1-3', 'wrong'], ['T1-4', 'no answer given']])
})
test('raised answers for polish or unknown ids are ignored and a missing fixed counts as declined', async () => {
  const { result } = await run(start, { [key(S1, 'review')]: () => ({ ...defaultsReview(), findings: [raisedT], polish: [{ file: 'a.js', line: 1, text: 'x' }] }),
    [key(S1, 'raised')]: answering({ id: 'a.js:1', fixed: false, reason: 'p' }, { id: 'T1-2', reason: '' }) })
  assert.deepEqual(result.declined_raised, [{ key: `${TAG}/T1-2`, id: 'T1-2', text: 'y.js:2 typo', reason: 'no reason given' }])
})
test('the final review records a declined raised finding and the write-up lists it', async () => {
  const { result, prompt } = await run(start, { 'final-review': () => ({ summary: 'S', ready: 'With fixes', findings: [F({ id: 'F-1', severity: 'low', likelihood: 'likely', text: 'q.js:1 odd' })], polish: [], pr_notes: [] }),
    [key('Final review', 'fix')]: answering({ id: 'F-1', fixed: false, reason: 'needs a design change' }) })
  assert.deepEqual(result.declined_raised, [{ key: `${TAG}/F-1`, id: 'F-1', text: 'q.js:1 odd', reason: 'needs a design change' }])
  assert.match(prompt(key('Write-up', 'write-up')), /Raised and declined[\s\S]*- F-1: q\.js:1 odd Declined: needs a design change/)
})
test("a revision records a raised finding from its own re-review that was declined, and its write-up lists it", async () => {
  const { result, prompt } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }, { id: 'PR2-2', disposition: 'raised', text: 'r' }]), {
    [key('Revision 2', 'fix r1')]: p => ({ ...defaults.fix(p), items: [{ id: 'PR2-1', answer: 'change', reason: '' }, { id: 'PR2-2', answer: 'reply', reason: 'thread' }] }),
    're-review': p => ({ ...defaults['re-review'](p), out_of_scope: [F({ id: 'PR2-R1-1', severity: 'low', likelihood: 'likely', text: 'n.js:1 x' })] }),
    [key('Revision 2', 'raised')]: answering({ id: 'PR2-R1-1', fixed: false, reason: 'unrelated' }) })
  assert.deepEqual(result.declined_raised, [{ key: `${TAG}/PR2-R1-1`, id: 'PR2-R1-1', text: 'n.js:1 x', reason: 'unrelated' }])   // PR2-2 is answered in its thread
  assert.match(prompt(key('Revision 2', 'write-up')), /Raised and declined[\s\S]*PR2-R1-1/)
  assert.deepEqual(result.replies.map(r => r.id), ['PR2-1', 'PR2-2'])   // no reply for the declined re-review finding
  assert.match(prompt(key('Revision 2', 'write-up')), /declined findings are not threads/)
  assert.match(prompt(key('Revision 2', 'write-up')), /declined findings are listed above/)
})
test("a revision records a declined raised re-review finding when the same round also has a blocked re-review finding", async () => {
  let n = 0
  const { result } = await run(round([{ id: 'PR2-1', disposition: 'blocked', text: 't' }]), {
    're-review': p => n++ === 0
      ? { results: [{ id: 'PR2-1', addressed: true, evidence: 'x.js:1' }], new_findings: [F({ id: 'PR2R1-1', text: 'blocked-again' })],
        out_of_scope: [F({ id: 'PR2R1-2', severity: 'low', likelihood: 'likely', text: 'n.js:1 x' })] }
      : defaults['re-review'](p),
    // A fixer that follows its prompt: told to answer change only, it answers change for everything.
    [key('Revision 2', 'fix r2')]: p => ({ ...defaults.fix(p), items: [{ id: 'PR2R1-1', answer: 'change', reason: '' },
      { id: 'PR2R1-2', answer: /Answer those change only/.test(p) ? 'change' : 'reply', reason: 'not worth it' }] }) })
  assert.deepEqual(result.declined_raised, [{ key: `${TAG}/PR2R1-2`, id: 'PR2R1-2', text: 'n.js:1 x', reason: 'not worth it' }])
})
test("a re-plan marks the carried declines as earlier and keeps same-id declines apart", async () => {
  const old = { id: 'T1-2', text: 'OLD-RAISED', reason: 'OLD-WHY' }
  const { result, prompt } = await run({ ...replanArgs, replan: { ...replanArgs.replan, declined_raised: [old] } }, { plan: replanned,
    [key(RS1, 'review')]: () => ({ ...defaultsReview(), findings: [raisedT] }), [key(RS1, 'raised')]: answering({ id: 'T1-2', fixed: false, reason: 'new' }) })
  assert.equal(result.declined_raised.length, 2)
  assert.equal(result.declined_raised[0].id, 'T1-2')
  assert.equal(result.declined_raised[0].earlier_run, true)
  assert.equal(result.declined_raised[1].id, 'T1-2')
  assert.ok(!result.declined_raised[1].earlier_run)
  assert.match(prompt(key('Write-up', 'write-up')), /- T1-2 \(from the earlier run\): OLD-RAISED/)
})
test("a re-plan carries the earlier run's declined raised findings beside its own", async () => {
  const old = { id: 'T1-2', text: 'OLD-RAISED', reason: 'OLD-WHY' }
  const { result, prompt } = await run({ ...replanArgs, replan: { ...replanArgs.replan, declined_raised: [old] } }, { plan: replanned,
    [key(RS1, 'review')]: () => ({ ...defaultsReview(), findings: [raisedT] }), [key(RS1, 'raised')]: answering({ id: 'T1-2', fixed: false, reason: 'new' }) })
  assert.deepEqual(result.declined_raised, [{ ...old, earlier_run: true }, { key: `${TAG}/T1-2`, id: 'T1-2', text: 'y.js:2 typo', reason: 'new' }])
  assert.match(prompt(key('Write-up', 'write-up')), /OLD-RAISED/)
})
test('every new decline is keyed by the run tag, a carried one keeps its key, and two runs never share a key', async () => {
  const old = { key: '20261201T0900Z/T1-2', id: 'T1-2', text: 'OLD', reason: 'w' }
  const { result } = await run({ ...replanArgs, run_tag: TAG, replan: { ...replanArgs.replan, declined_raised: [old] } }, { plan: replanned,
    [key(RS1, 'review')]: () => ({ ...defaultsReview(), findings: [raisedT] }), [key(RS1, 'raised')]: answering({ id: 'T1-2', fixed: false, reason: 'new' }) })
  assert.deepEqual(result.declined_raised.map(d => d.key), ['20261201T0900Z/T1-2', `${TAG}/T1-2`])
  assert.equal(new Set(result.declined_raised.map(d => d.key)).size, 2)
})
test('run_tag must be a launch time like 20261218T0242Z', async () => {
  for (const bad of [undefined, '', 'tag', '2026-12-18T02:42Z', 5]) await refused({ ...start, run_tag: bad }, /^run_tag\b/)
})
test('with nothing declined the list is empty and the write-up is not asked for the heading', async () => {
  const { result, prompt } = await run(start)
  assert.deepEqual(result.declined_raised, []); assert.doesNotMatch(prompt(key('Write-up', 'write-up')), /Raised and declined/)
  assert.ok('declined_raised' in (await run(start, { [key(S2, 'review')]: () => null })).result)
})
