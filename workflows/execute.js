export const meta = {
  name: 'execute',
  description: 'dev-work: plan, build and review a design',
  whenToUse: 'Started by the dev-work develop skill.',
  phases: [{ title: 'Plan' }, { title: 'Final review' }, { title: 'Write-up' }],
}

// args: { files, robustness, run_tag, base, feedback?, revision?, head?, replan? }
//   files        { design, pr_template?, previous_plan?, decision?, pr_body? }, each { path, hash }: the fixed path of a
//                file develop staged in the worktree and its git hash. Required: design always; pr_template on a first
//                run and a re-plan; previous_plan on a re-plan; pr_body on a revision. argsProblem checks the form.
//   robustness   prototype, personal or production, read by develop from the design; there is no default
//   run_tag      the launch time in UTC, such as 20261218T0242Z; every new declined_raised entry's key is <run_tag>/<id>.
//                A resume passes the same tag.
//   base         the commit the branch starts from (40 hex)
//   feedback     for a revision: [{ id, disposition: 'blocked'|'raised'|'edit'|'polish', text, path?, start_line?, line?,
//                replacement? }], the reviewer's findings and the user's clear edits; develop answers discussion itself.
//                A polish item with no start_line is the single line `line`.
//   revision     the revision number
//   head         for a revision: the branch's commit id before the revision
//   replan       to re-plan a branch an earlier run built part of: { source, tasks, rulings, backlog, rerouted,
//                open_findings, declined_raised, head }. source is 'paused' or 'failed' when the earlier run's
//                result exists, 'saved-plan' when only its plan and the branch do (then tasks, rulings, backlog
//                and open_findings are empty); head is the branch's current commit. The old plan and the decision
//                are files.previous_plan and files.decision. Each planned task comes back kept, revised, new or dropped,
//                and only revised and new tasks are built.
//
// Every agent runs in the session's working directory, the worktree, as a dev-work worker: it gets only
// its prompt, never the threads tools. Relayed documents (the design, the PR template, the old plan, the
// decision, the PR description) are files in .dev-work/, named in prompts by path and hash; results are structured and
// no agent exists only to run a command. The run's record is its
// transcript, and a relaunch in the same session replays completed agents.
//
// Reviewers report failures, never fixes, each with kind, severity, likelihood and a case. Code routes each to a
// disposition from the robustness argument (the shared routing block below): blocked findings go to the fix
// loop and are re-reviewed, raised ones are fixed or declined without re-review, backlog and drop are recorded.
//
// The implementer, task reviewer, re-reviewer and branch reviewer prompts are adapted from Superpowers
// 7.0.1 (subagent-driven-development's implementer, task-reviewer and re-review templates, and
// requesting-code-review's code-reviewer template), and the planner's from writing-plans (7.0.2): same
// process and wording, with text in and out
// instead of brief, report and diff files. Following later Superpowers changes is a deliberate step.
const A = args

// ---- shared routing: begin ----
// Copied byte for byte into workflows/review-wf.js and workflows/execute.js; tests/routing.test.mjs fails if the copies
// differ. Execute's DISPOSITIONS (re-plan dispositions) is a different thing and keeps its name.
const KIND_VALUES = ['defect', 'completeness', 'robustness', 'maintainability']
const SEVERITY_VALUES = ['high', 'medium', 'low']
const LIKELIHOOD_VALUES = ['likely', 'plausible', 'remote']
const ROBUSTNESS_LEVELS = ['prototype', 'personal', 'production']
const DISPOSITION_VALUES = ['blocked', 'raised', 'polish', 'backlog', 'drop']
// Columns: likely, plausible, remote.
const ROUTES = {
  personal: {
    high: ['blocked', 'blocked', 'raised'],
    medium: ['blocked', 'blocked', 'backlog'],
    low: ['raised', 'backlog', 'drop'],
  },
  production: {
    high: ['blocked', 'blocked', 'raised'],
    medium: ['blocked', 'blocked', 'raised'],
    low: ['raised', 'backlog', 'drop'],
  },
  prototype: {
    high: ['blocked', 'blocked', 'raised'],
    medium: ['blocked', 'raised', 'drop'],
    low: ['drop', 'drop', 'drop'],
  },
}
// An unknown severity or likelihood fails closed to blocked; an unknown level is read as production.
const route = (severity, likelihood, level) => {
  const table = ROUTES[Object.hasOwn(ROUTES, level) ? level : 'production']
  const row = Object.hasOwn(table, severity) ? table[severity] : null
  const column = LIKELIHOOD_VALUES.indexOf(likelihood)
  return row && column >= 0 ? row[column] : 'blocked'
}
const TEST_WEAKENING = `Test weakening. A change that weakens an existing test is a blocking finding unless the design or the pull request's description names it and says why. Weakening is anything that lets a test pass in more cases than before: removing or loosening an assertion, skipping a test, adding an exception or an entry to an allowed list, or changing shared test code that decides whether a result passes, such as helpers, matchers, fixtures and stand-ins. Making a test stricter, turning a skipped test back on, and removing an exception the code no longer needs aren't weakening. Read every change to a test file or shared test code that existed before this change with that question. A weakened test is high severity: a check that passes when it should fail.`
const FINDING_GUIDE = [
  'A finding is about a failure: what goes wrong, the mechanism, and a concrete case where it happens. It carries no fix, at any severity: never a fix or a prescribed change. It may name a pattern elsewhere in the repository as context, never as a prescription.',
  'Kind, for the reader: defect, completeness (part of the spec, a use case or an edge case missing), robustness, or maintainability.',
  'Severity, by what happens if the failure occurs. high: a wrong result nobody notices; data or secrets lost or exposed; a design anti-goal broken; a check that passes when it should fail, including a regression CI would let through. medium: a visible failure someone has to work around, re-run or fix by hand. low: nothing goes wrong now; the cost is paid later by whoever maintains or changes the code.',
  'Likelihood, of the failure case. likely: the main path, or a use the tracer found. plausible: realistic but uncommon (a re-run, a missing mount, a typo in a config file). remote: needs conditions nobody is known to hit; the finding names them.',
  'Plan or design text is never a reason to lower severity.',
].join(' ')
// ---- shared routing: end ----
// Progress: every agent runs under the current heading with a short name that says only what the heading doesn't.
// `where` is the heading as a failure's stage names it (a build step adds its plan task number when that differs).
let heading = '', where = '', lastStage = ''
const enter = (title, at = title) => { heading = title; where = at; phase(title) }
const stage = name => `${where}, ${name}`
const fail = name => result('failed', { stage: stage(name) })
const ag = (prompt, opts = {}) => { lastStage = stage(opts.label); return agent(prompt, { agentType: 'dev-work:worker', ...opts, phase: heading }) }
// A build step's heading: its number among the tasks this run builds, and what it builds.
// A planner's label is display text, so it is cleaned here and never trusted: a bad one falls back to the title, then to none.
const cut40 = s => { const cps = [...s]; if (cps.length <= 40) return s
  let head = cps.slice(0, 39).join(''); if (cps[39] !== ' ' && head.includes(' ')) head = head.slice(0, head.lastIndexOf(' '))
  return `${head.trimEnd()}…` }
const cleanLabel = s => (typeof s !== 'string' ? '' : cut40(s.replace(/\p{Cc}/gu, c => (/\s/.test(c) ? ' ' : '')).replace(/[,:()]/g, ' ').replace(/\s+/g, ' ').trim()))
const hasWord = s => /[\p{L}\p{N}]/u.test(s)
const stepLabel = t => { const l = cleanLabel(t.label); if (hasWord(l)) return l; const c = cleanLabel(t.title); return hasWord(c) ? c : '' }
const stepHeading = (i, n, label) => (label ? `Build step ${i}/${n}: ${label}` : `Build step ${i}/${n}`)
const CAP = 5
const TIERS = ['haiku', 'sonnet', 'opus']
const up = m => TIERS[Math.min(TIERS.indexOf(m) + 1, TIERS.length - 1)]
const effort = m => (m === 'opus' ? 'high' : 'medium')
const atLeast = (m, floor) => TIERS[Math.max(TIERS.indexOf(m), TIERS.indexOf(floor))]

const str = { type: 'string' }, bool = { type: 'boolean' }, int = { type: 'integer' }
const SHA = { type: 'string', pattern: '^[0-9a-f]{40}$', description: 'the full 40-character commit id from `git rev-parse HEAD`, nothing else' }
const obj = (props, req = Object.keys(props)) => ({ type: 'object', properties: props, required: req })
const arr = items => ({ type: 'array', items })
const oneOf = values => ({ type: 'string', enum: values })
// The fixed path of each file develop stages in the worktree.
const FILE_PATHS = { design: '.dev-work/design.md', pr_template: '.dev-work/pr-template.md', previous_plan: '.dev-work/previous-plan.md', decision: '.dev-work/decision.md', pr_body: '.dev-work/pr-body.md' }
// The first problem with the arguments, starting with the argument's name, or '' when they are valid.
const argsProblem = a => {
  const files = a.files
  if (typeof files !== 'object' || files === null || Array.isArray(files)) return 'files must be an object'
  for (const name of Object.keys(files)) if (!Object.hasOwn(FILE_PATHS, name)) return `files.${name} is not a file this workflow takes`
  const kindOfRun = a.feedback ? 'a revision' : a.replan ? 'a re-plan' : 'a first run'
  const required = ['design', ...(a.feedback ? ['pr_body'] : a.replan ? ['pr_template', 'previous_plan'] : ['pr_template'])]
  for (const name of required) if (!Object.hasOwn(files, name)) return `files.${name} is required on ${kindOfRun}`
  for (const [name, entry] of Object.entries(files)) {
    if (typeof entry !== 'object' || entry === null) return `files.${name} must be { path, hash }`
    if (entry.path !== FILE_PATHS[name]) return `files.${name}.path must be ${FILE_PATHS[name]}; got ${JSON.stringify(entry.path)}`
    if (typeof entry.hash !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.hash)) return `files.${name}.hash must be 40 or 64 lowercase hex characters; got ${JSON.stringify(entry.hash)}`
  }
  if (!ROBUSTNESS_LEVELS.includes(a.robustness)) return `robustness must be prototype, personal or production; got ${JSON.stringify(a.robustness)}`
  if (typeof a.run_tag !== 'string' || !/^\d{8}T\d{4}Z$/.test(a.run_tag)) return `run_tag must look like 20261218T0242Z; got ${JSON.stringify(a.run_tag)}`
  return ''
}
// The robustness argument routes every finding in this run.
const LEVEL = A.robustness
const FINDING = obj({ id: str, kind: oneOf(KIND_VALUES), severity: oneOf(SEVERITY_VALUES), likelihood: oneOf(LIKELIHOOD_VALUES),
  text: { type: 'string', description: 'file:line, what goes wrong and why; no fix' }, case: { type: 'string', description: 'a concrete input or state where it happens' } })
const POLISH = obj({ file: str, line: int, text: { type: 'string', description: 'the exact replacement for that line' } })
const PLAN = obj({ overview: str, global_constraints: str, review_focus: str, assumptions: arr(str), follow_ups: arr(str), tasks: arr(obj({ n: int, title: str, label: { type: 'string', description: 'two to four words naming the thing the step builds' }, text: str })) })
const DISPOSITIONS = ['kept', 'revised', 'new', 'dropped']
const REPLAN = { ...PLAN, properties: { ...PLAN.properties, tasks: arr(obj({ n: int, title: str, label: PLAN.properties.tasks.items.properties.label, text: str, disposition: { type: 'string', enum: DISPOSITIONS }, reason: str, from: { type: 'integer', description: 'for a kept or revised task, the old plan task number it comes from, as the outcomes list numbers it' } }, ['n', 'title', 'label', 'text', 'disposition', 'reason'])) } }
const IMPL = obj({
  status: { type: 'string', enum: ['DONE', 'DONE_WITH_CONCERNS', 'NEEDS_CONTEXT', 'BLOCKED'] },
  head_sha: SHA,
  summary: { type: 'string', description: 'under 15 lines: commits (short id and subject), a one-line test summary, concerns' },
  report: { type: 'string', description: 'the full report described under Report Format' },
  red: { type: 'string', description: 'the test command and its failing output before you implemented, or "not applicable: " and why' },
}, ['status', 'head_sha', 'summary', 'report', 'red'])
const REVIEW = obj({ spec_verdict: { type: 'string', enum: ['pass', 'fail'] }, cannot_verify: arr(str), quality_verdict: { type: 'string', enum: ['Approved', 'Needs fixes'] }, findings: arr(FINDING), polish: arr(POLISH), pr_notes: arr(str) })
const ANSWERS = ['change', 'reply', 'question']
const FEEDBACK_FIX = { ...IMPL, properties: { ...IMPL.properties, items: arr(obj({ id: str, answer: oneOf(ANSWERS), reason: str })) }, required: [...IMPL.required, 'items'] }
// A raised finding is fixed or declined; the fixer says which for each one, so a decline is recorded with its reason.
const RAISED_ANSWERS = arr(obj({ id: str, fixed: bool, reason: str }))
const FIX = { ...IMPL, properties: { ...IMPL.properties, raised_answers: RAISED_ANSWERS }, required: [...IMPL.required, 'raised_answers'] }
const POLISHED = obj({ decisions: arr(obj({ id: str, accept: bool, reason: str })), head_sha: SHA, test_command: str })
const POLISH_CHECK = obj({ commits: int, diff: str, test_exit: int, images: arr(obj({ id: str, text: str })) })
const REREVIEW = obj({ results: arr(obj({ id: str, addressed: bool, evidence: { type: 'string', description: 'file:line showing the fix, or the evidence that it should not change' } })), new_findings: arr(FINDING), out_of_scope: arr(FINDING), pr_notes: arr(str) })
const FINAL = obj({ summary: str, ready: oneOf(['Yes', 'No', 'With fixes']), findings: arr(FINDING), polish: arr(POLISH), pr_notes: arr(str) })
// A finding counts as addressed only with evidence: a bare "addressed" from a quick look doesn't close it.
const closed = rr => new Set(rr.results.filter(r => r.addressed && (r.evidence || '').trim()).map(r => r.id))
const QUESTION = obj({ question: str, reason: { type: 'string', enum: ['expensive to reverse', 'scope creep'] }, why: str, if_guessed: str, options: arr(str), recommendation: str })
const RULINGS = { rulings: arr(str), question: QUESTION }
// The invisible line /dev-work:review reads to tell develop's replies from a person's.
const DEV_MARK = (r, status, answer) => `<!-- dev-work:develop revision=${r} status=${status} answer=${answer} -->`
// Whether a polish commit's `git diff -U0` stays inside the accepted suggestions: every file is an accepted suggestion's
// path, every hunk's old range lies inside the lines of one accepted suggestion on that path, and every line the hunk
// adds is a line of that suggestion's replacement. A pure insertion (old count 0) sits after old line a, so it may
// follow the line before the range or any line in it.
const polishInside = (diff, accepted) => {
  const lines = String(diff || '').split('\n')
  let file = null, hunk = null, rest = [0, 0], inBlock = false, hunks = 0
  for (const l of lines) {
    if (rest[0] > 0 || rest[1] > 0) {
      if (l.startsWith('\\')) continue
      if (l.startsWith('-')) rest[0]--
      else if (l.startsWith('+')) {
        rest[1]--
        if (!hunk.replacement.split('\n').includes(l.slice(1))) return false
      } else { rest[0]--; rest[1]-- }
      continue
    }
    if (l.startsWith('diff ')) { if (inBlock && !hunks) return false; file = null; hunks = 0; inBlock = true }
    else if (l.startsWith('+++ ')) { inBlock = true; const m = /^\+\+\+ b\/(.*)$/.exec(l); file = m ? m[1] : false; if (file === false || !accepted.some(f => f.path === file)) return false }
    else if (l.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l)
      if (!m || file === null) return false
      const a = Number(m[1]), b = m[2] === undefined ? 1 : Number(m[2])
      const c = m[3] === undefined ? 1 : Number(m[3])
      hunk = accepted.find(f => f.path === file && (b === 0 ? a >= f.start_line - 1 && a <= f.line : a >= f.start_line && a + b - 1 <= f.line))
      if (!hunk) return false
      rest = [b, c]; hunks++
    } else if (l !== '' && !l.startsWith('\\') && !l.startsWith('--- ') && !l.startsWith('index ')) return false // rename, mode, binary, new/deleted file
  }
  // Every file block needs a path and at least one hunk; an empty diff is not a polish commit.
  return inBlock && file !== null && hunks > 0
}
// Where each accepted suggestion's replacement should sit in the polished commit: its lines run from the suggestion's
// start line, moved by what the earlier accepted suggestions in the same file added or removed. `want` is the exact text.
const repLines = r => r === '' ? [] : String(r).replace(/\n$/, '').split('\n')
const postRanges = accepted => {
  const out = []
  for (const path of [...new Set(accepted.map(f => f.path))]) {
    let shift = 0
    for (const f of accepted.filter(x => x.path === path).sort((a, b) => a.start_line - b.start_line)) {
      const n = repLines(f.replacement).length
      out.push({ id: f.id, path, from: f.start_line + shift, to: f.start_line + shift + n - 1, want: repLines(f.replacement).join('\n') })
      shift += n - (f.line - f.start_line + 1)
    }
  }
  return out
}
// The commit's content at each range equals the accepted replacement exactly (not merely made of its lines).
const polishMatches = (images, ranges) => ranges.every(r => {
  const i = (images || []).find(x => x.id === r.id)
  return !!i && String(i.text).replace(/\n$/, '') === r.want
})
const asks = r => !!(r && r.question && typeof r.question.question === 'string' && r.question.question.trim())
const ASKING = `Return a question for the user only when a wrong guess would be expensive to reverse (a large part would have to be rebuilt, or something would ship that loses data or breaks users' trust), or when doing it would be significant scope creep beyond what the design asked for, so the user decides whether it is now or later. Anything cheap to reverse is a ruling, not a question. A question gives the question in plain terms, reason (expensive to reverse or scope creep) and why, if_guessed (what goes wrong if you guess), the options, and your recommendation. Leave question out when you have none.`

// Added to every PR description the workflow writes, so it's always there whatever the template.
const FOOTER = '\n\n---\nWritten by agents with [dev-work](https://github.com/sebmartin/dev-work).'
// A revision is given the PR's current description, which already ends with the footer; strip any before adding one.
// Tolerant of CRLF (a description edited on GitHub comes back with \r\n), a changed link or a missing period.
const FOOTER_RE = /\n*-{3,}[ \t]*\n[ \t]*Written by agents with \[dev-work\]\([^)]*\)\.?[ \t]*/g
const withFooter = body => body.replace(/\r\n/g, '\n').replace(FOOTER_RE, '').trimEnd() + FOOTER
const LOCAL = 'Work only in this checkout, your current directory: commit on the current branch, never push or touch a remote. Never open a pull request. Add every change as a new commit: never amend, rebase, reset or otherwise rewrite commits, and never force-add ignored files (no `git add -f`). Put any scratch files in .dev-work/scratch/ in this checkout, never anywhere else.'
const NO_SUB = 'Do all of this yourself. Never spawn a subagent to do part of it, and above all never spawn a reviewer to check your work.'
// A relayed file is named in a prompt by its fixed path and its hash, so a change to its contents changes the prompt and
// a resume re-runs the agent. argsProblem has checked every entry the run needs.
const at = name => `\`${FILE_PATHS[name]}\` (version \`${A.files[name].hash}\`)`
const FILE_NOUN = { design: 'The design', pr_template: 'The pull request template', previous_plan: 'The old plan', decision: 'The decision that changed the design', pr_body: "The pull request's current description" }
const fileRef = (name, how) => `${FILE_NOUN[name]} is ${at(name)}. ${how === 'read' ? 'Read all of it before anything else.' : 'Consult it as needed.'} Do not edit it.${name === 'pr_body' ? ' It is a read-only copy of the description as it stands on GitHub; if you are asked for a description, return the full new text.' : ''}`
const INPUTS = () => `\nInput files, if any, are in .dev-work/inputs/; the design, ${at('design')}, says what each one is.`
// A finding as the fixers and re-reviewers see it. Revision feedback carries only an id, a disposition and text.
const fmt = fs => fs.map(f => {
  const tags = [f.disposition, f.kind, f.severity && `${f.severity}, ${f.likelihood}`].filter(Boolean).join(' · ')
  return `- ${f.id}${tags ? ` (${tags})` : ''}: ${f.text}${f.case ? ` Case: ${f.case}` : ''}`
}).join('\n')
// Raised findings and polish, given to an implementer beside the blocked findings, or on their own.
// The replacement is fenced past any run of backticks in it, so it reaches the implementer exactly.
const fenced = text => { const f = '`'.repeat(Math.max(3, ...(String(text).match(/`+/g) || []).map(r => r.length + 1))); return `${f}\n${text}\n${f}` }
const polishLines = ps => ps.map(p => `- Polish ${p.file}:${p.line}: replace that line with exactly:\n${fenced(p.text)}`).join('\n')
// The write-up's section on raised findings an agent declined; empty when none were.
const declinedSection = list => list.length ? `\nRaised findings an agent declined (put them in the description under a short heading of their own, "Raised and declined", one line each with its reason):\n${list.map(d => `- ${d.id}${d.earlier_run ? ' (from the earlier run)' : ''}: ${d.text} Declined: ${d.reason}`).join('\n')}\n` : ''
const unreviewed = ({ raised, polish }) => !(raised.length || polish.length) ? ''
  : `Fix each of these, or decline it with a reason in your report; these are not re-reviewed:\n${[fmt(raised), polishLines(polish)].filter(Boolean).join('\n')}${raised.length ? '\nReturn in raised_answers one entry for each finding above that is not polish: its id, fixed true or false, and for one you did not fix, the reason in a sentence.' : ''}`
const same = (a, b) => !!a && !!b && a === b

const rulings = []
// backlog: for later, offered as todos at close. dropped: the run's record only. rerouted: findings the arbiter
// re-routed. pr_notes: stale pull request text, for the write-up. open_findings: what was
// open when the run paused or failed. openBefore: what was open when the run before a re-plan ended; the planner
// sees it, and it is carried only by a run that pauses or fails again, so a done run never lists it as open.
const backlog = [], dropped = [], rerouted = [], pr_notes = [], open_findings = [], openBefore = []
// Raised findings that an agent declined or left unanswered: { key, id, text, reason }. The key, <run_tag>/<id>, is unique across
// runs, so develop can log a result's entries idempotently; a carried entry keeps the key it has. Polish is not recorded. A re-plan carries the list.
const declined_raised = []
const declinedEntry = (f, reason) => ({ key: `${A.run_tag}/${f.id}`, id: f.id, text: f.text, reason })
// Records the raised findings the answers do not say were fixed. Answers for other ids are ignored.
const recordRaised = (raised, answers) => {
  const said = new Map((Array.isArray(answers) ? answers : []).map(a => [a && a.id, a]))
  for (const f of raised || []) {
    const a = said.get(f.id)
    if (!a) declined_raised.push(declinedEntry(f, 'no answer given'))
    else if (a.fixed !== true) declined_raised.push(declinedEntry(f, (typeof a.reason === 'string' && a.reason.trim()) || 'no reason given'))
  }
}
const rule = (...lines) => rulings.push(...lines)
// Sets each finding's disposition once, from its severity and likelihood at this design's level, and records the
// ones that leave the run. Returns those the run still acts on.
const routeFindings = (findings, prefix) => {
  const blocked = [], raised = []
  for (const f of findings) {
    const g = { ...f, disposition: route(f.severity, f.likelihood, LEVEL) }
    if (g.disposition === 'blocked') blocked.push(g)
    else if (g.disposition === 'raised') raised.push(g)
    else if (g.disposition === 'backlog') backlog.push(`${prefix} ${g.id}: ${g.text}`)
    else dropped.push(`${prefix} ${g.id}: ${g.text} (${g.severity}, ${g.likelihood} at ${LEVEL})`)
  }
  return { blocked, raised }
}

// Re-plan mode: the earlier run's rulings and findings carry over, marked as such, and the branch's
// current commit is where building resumes.
const RP = A.replan || null
// A re-plan resumes building from replan.head, so a missing or malformed one fails the run before the
// planner instead of reviewing the wrong range.
const replanHeadOk = !!RP && /^[0-9a-f]{40}$/.test(RP.head || '')
if (RP) {
  rule(...(RP.rulings || []).map(x => `Before the re-plan: ${x}`))
  // A run saved by an earlier version holds other fields instead: those still open when it paused, and the things
  // it left for later. They are read into the current ones, so the planner sees them too.
  const strs = x => (Array.isArray(x) ? x : []).map(y => (typeof y === 'string' ? y : JSON.stringify(y)))
  RP.open_findings = [...strs(RP.open_findings), ...strs(RP.parked), ...strs(RP.surfaced)]
  RP.backlog = [...strs(RP.backlog), ...strs(RP.deferred), ...strs(RP.declined), ...strs(RP.follow_ups)]
  backlog.push(...RP.backlog.map(x => `before the re-plan: ${x}`))
  rerouted.push(...(RP.rerouted || []).map(x => `before the re-plan: ${x}`))
  openBefore.push(...RP.open_findings.map(x => `before the re-plan: ${x}`))
  // Ids restart every run, so a carried decline is marked with a field, and keeps its own id.
  declined_raised.push(...(Array.isArray(RP.declined_raised) ? RP.declined_raised : []).filter(x => typeof x === 'object' && x !== null && !Array.isArray(x))
    .map(x => ({ ...x, earlier_run: true })))
}
// A task the re-planner left without a disposition is built: it counts as new, never as kept.
// A task counts as kept only if the earlier run's outcomes show the task it names in `from` built and reviewed
// (done, or kept by an earlier re-plan): a kept task with no `from`, or whose `from` wasn't finished, is built.
// Matching on `from` rather than the task's new number means renumbering can't pair it with a different task.
// With only the saved plan there are no outcomes, so the planner's check of the code is all there is.
// Two kept tasks can't both claim the same earlier task: only the first is accepted.
const firstClaim = t => plan.tasks.find(x => x.disposition === 'kept' && x.from === t.from) === t
const builtBefore = t => RP.source === 'saved-plan' || (Number.isInteger(t.from) && firstClaim(t) && (RP.tasks || []).some(o => o.task === t.from && ['done', 'kept'].includes(o.state)))
const demoted = t => !!RP && t.disposition === 'kept' && !builtBefore(t)
const disposition = t => (RP && DISPOSITIONS.includes(t.disposition) && !demoted(t) ? t.disposition : 'new')
const demotedBecause = t => !Number.isInteger(t.from) ? 'it names no earlier task in from'
  : !firstClaim(t) ? `another kept task already comes from earlier task ${t.from}`
  : `the earlier run does not record task ${t.from} as done`
// Only an earlier task recorded as in progress left partial commits on the branch.
const partlyBuilt = t => Number.isInteger(t.from) && firstClaim(t) && (RP.tasks || []).some(o => o.task === t.from && o.state === 'in progress')
const why = t => `${t.reason || 'no reason given'}${demoted(t) ? `; marked kept, but ${demotedBecause(t)}, so it is built` : ''}`
const skipped = t => ['kept', 'dropped'].includes(disposition(t))

// The run's state, kept where result() can reach it from any ending, including a revision that never plans.
let plan = null, planText = ''
let steps = []                // the plan tasks this run builds, in plan order
const entries = []            // outcomes of the tasks finished so far
let current = null            // { n, base } of the task in hand
let openNow = null            // { prefix, items }: the findings open in whichever phase is running
let branchHead = replanHeadOk ? RP.head : A.base
const outcomes = () => !plan ? [] : plan.tasks.map(t => {
  const done = entries.find(e => e.task === t.n)
  if (done) return done
  if (current && current.n === t.n) return { task: t.n, title: t.title, state: 'in progress', commits: same(current.base, branchHead) ? 'none' : `${current.base.slice(0, 7)}..${branchHead.slice(0, 7)}`,
    review: current.review ? `${current.review}; ${current.open.length} finding(s) open` : 'not reviewed yet' }
  return { task: t.n, title: t.title, state: 'not started' }
})
const replanCounts = () => Object.fromEntries(DISPOSITIONS.map(d => [d, plan.tasks.filter(t => disposition(t) === d).length]))
const result = (status, extra = {}) => {
  // The task in hand has not passed review: the findings still open on it go into the failed result.
  const tasks = outcomes()
  // Whatever is open in the running phase (task, final review or revision) is recorded on any failure or pause.
  if (openNow && (status === 'failed' || status === 'paused')) recordOpen(openNow.prefix, openNow.items, status)
  openNow = null
  const open = status === 'failed' || status === 'paused' ? [...openBefore, ...open_findings] : open_findings
  const obj = { status, head: branchHead, plan: planText, tasks, rulings, backlog, dropped, rerouted, pr_notes, declined_raised, open_findings: open,
    ...(RP && plan ? { replan_counts: replanCounts() } : {}), ...extra }
  return { ...obj, report: reportOf(obj) }
}
// The end-of-run report as fixed lines, so develop prints it as it is. A line with nothing to say is left out.
const reportOf = r => {
  const short = x => String(x || '').slice(0, 7)
  const review = !!A.feedback
  const R = A.revision || 1
  const range = `${short(review ? A.head || A.base : A.base)}..${short(r.final_head || r.head)}`
  const prefix = review ? `Revision ${R}` : 'Build'
  const counted = (r.tasks || []).filter(t => t.state !== 'dropped')
  const list = parts => parts.filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(', ')
  if (r.status === 'paused') {
    const m = /^task (\d+)$/.exec(r.at || '')
    // The build step is the task's place among the steps this run builds, so the line agrees with the progress headings.
    const step = m ? steps.findIndex(t => t.n === Number(m[1])) : -1
    // A revision's `at` repeats the revision ("revision 2"): drop it from the line.
    const rest = review ? String(r.at || '').replace(new RegExp(`^revision ${R}\\b\\s*`), '') : null
    const where = step >= 0 ? ` at build step ${step + 1} of ${steps.length}` : review ? (rest ? ` at the ${rest}` : '') : ` at ${r.at}`
    return `- ${prefix} paused${where}, ${range}`
  }
  if (r.status === 'failed') return `- ${prefix} failed at ${review ? String(r.stage || '').replace(new RegExp(`^${prefix},\\s*`), '') : r.stage}, ${range}${r.error ? `: ${r.error}` : ''}`
  const lines = []
  if (review) {
    const outs = Object.values(r.outcome || {})
    const threads = list([[outs.filter(o => o === 'change').length, 'changed'], [outs.filter(o => o === 'reply').length, 'replied'], [outs.filter(o => o === 'question').length, 'asked']])
    lines.push(`- ${prefix}: ${range}${threads ? `. Threads: ${threads}` : ''}`)
    if (r.pr_body) lines.push('- Description: updated')
    if (r.polish) lines.push(`- Polish: ${r.polish}`)
    return lines.join('\n')
  }
  const built = counted.filter(t => ['done', 'kept'].includes(t.state)).length
  lines.push(`- Build: done, ${range}. Tasks: ${built} of ${counted.length}`)
  const later = (r.backlog || []).length
  if (later) lines.push(`- For later: ${later}`)
  return lines.join('\n')
}
// Findings still open when a question or a failure ends the run are recorded, so the result holds them.
const setOpen = (prefix, items) => { openNow = items && items.length ? { prefix, items } : null }
const recordOpen = (prefix, open, how) => open.forEach(f => open_findings.push(`${prefix} ${f.id}: ${f.text}${f.case ? ` Case: ${f.case}` : ''} (open when the run ${how})`))
const pause = (question, at, extra = {}) => result('paused', { at, question, ...extra })
// A pause with no question from an agent: the run says what it could not settle.
const plainQuestion = (question, ifGuessed) => ({ question, reason: 'expensive to reverse', why: 'the run could not settle this without guessing', if_guessed: ifGuessed, options: [], recommendation: '(none given)' })

// ---------- Prompts ----------
const implementerPrompt = ({ n, title, text, context, constraints, applicable, fix }) => `You are implementing Task ${n}: ${title}

## Task Description

${text}

## Context

${context}

Global constraints from the design and plan that bind this task:
${constraints}
${applicable.length ? `\nRulings made in this run that bind your work (the design is the binding authority; these settle what it and the plan left open):\n${applicable.join('\n')}\n` : ''}${INPUTS()}
## Your Job

1. Implement exactly what the task specifies
2. Write tests (following TDD if the task says to: write the failing test, run it and see it fail for the expected reason, then implement)
3. Verify implementation works
4. Commit your work
5. Self-review (see below)
6. Report back

Nobody will answer questions while you work. If something is unexpected or unclear, don't guess on anything that matters: report NEEDS_CONTEXT or BLOCKED (below) with the specifics.

While iterating, run the focused test for what you're changing; run the full suite once before committing, not after every edit.

${LOCAL}

## You Do Not Dispatch Subagents

${NO_SUB} Self-review (below) means reading your own diff. Review is the controller's job: after you report, a fresh reviewer checks your diff. A reviewer you spawn duplicates that review at full cost, and its approval counts for nothing.

## Code Organization

- Follow the file structure defined in the plan
- Each file should have one clear responsibility with a well-defined interface
- If a file you're creating is growing beyond the plan's intent, stop and report it as DONE_WITH_CONCERNS; don't split files on your own without plan guidance
- If an existing file you're modifying is already large or tangled, work carefully and note it as a concern in your report
- In existing codebases, follow established patterns. Improve code you're touching the way a good developer would, but don't restructure things outside your task.

## When You're in Over Your Head

It is always OK to stop and say "this is too hard for me." Bad work is worse than no work. You will not be penalized for escalating.

STOP and escalate when:
- The task requires architectural decisions with multiple valid approaches
- You need to understand code beyond what was provided and can't find clarity
- You feel uncertain about whether your approach is correct
- The task involves restructuring existing code in ways the plan didn't anticipate
- You've been reading file after file trying to understand the system without progress

How to escalate: return status BLOCKED or NEEDS_CONTEXT, and say in the report specifically what you're stuck on, what you've tried, and what kind of help you need. Before you do, leave the working tree clean: commit what is worth keeping (say in the commit message that it is unfinished) and discard the rest. Only committed work survives a pause.

## Before Reporting Back: Self-Review

Review your work with fresh eyes:
- Completeness: did I fully implement everything in the task? Did I miss any requirements? Are there edge cases I didn't handle?
- Quality: is this my best work? Are names clear and accurate? Is the code clean and maintainable?
- Discipline: did I avoid overbuilding (YAGNI)? Did I only build what was requested? Did I follow existing patterns?
- Testing: do tests verify behavior, not mocks? Did I follow TDD if required? Is the test output pristine?

If you find issues during self-review, fix them now before reporting.
${fix ? `\n## Fix Round\n\n${fix}\n` : ''}
## Report Format

Return your report in the report field (not in a file):
- What you implemented (or attempted, if blocked)
- What you tested and the test results
- TDD evidence, if the task required TDD: RED: the command, the relevant failing output before implementation, and why the failure was expected; GREEN: the command and the relevant passing output after
- Files changed
- Self-review findings, if any
- Any issues or concerns

Return in red the failing run that shows your new tests check the new code: the command and the relevant failing output, captured before you implemented. If no test could fail first (the task changes no behaviour, or it is a fix with no new test), write "not applicable: " and why.

Return in summary, under 15 lines: the commits created (short id and subject), a one-line test summary, and your concerns. head_sha is the full commit id from \`git rev-parse HEAD\` when you finish.

Use DONE_WITH_CONCERNS if you completed the work but have doubts about correctness. Use BLOCKED if you cannot complete the task. Use NEEDS_CONTEXT if you need information that wasn't provided. Never silently produce work you're unsure about.`

const TRACE = 'Before you judge a finding low or remote, or call it harmless, and for anything the change removes, moves or recreates (a file, a directory, a worktree, saved state), trace what later reads or relies on it, in this change and in the code around it. Ask what breaks because it is gone, not only whether anything is lost.'
const diffCommands = (from, to) => `\`git log --oneline ${from}..${to}\`, \`git diff --stat ${from}..${to}\` and \`git diff ${from}..${to}\``
const FOCUS = focus => `Review Focus from the plan: failures no task's tests may exercise; check the ones this task owns.\n${focus || '(none)'}`
const POLISH_ASK = 'polish: exact edits that lead nobody astray (a clearer name, a wrong comment, a typo), each with its file, its line and the exact replacement text for that line. An edit that could change behaviour is a finding, not polish.'
const PR_NOTES_ASK = "pr_notes: a note for each place the pull request's text (its title or description) is stale or wrong. That is never a finding; leave the list empty when there is none."

const taskReviewerPrompt = ({ n, title, text, constraints, focus, report, concerns, base, head, evidenceOnly, revising }) => `You are reviewing one task's implementation: first whether it matches its requirements, then whether it is well-built. This is a task-scoped gate, not a merge review; a broad whole-branch review happens separately after all tasks are complete.

## What Was Requested

Task ${n}: ${title}

${text}

Global constraints from the design and plan that bind this task:
${constraints}

${FOCUS(focus)}
${revising ? `${revising}\n\nBecause this task revises code already on the branch before Base, a requirement that code already on the branch meets is not Missing, and a listed file the diff never touches is not a Missing finding for that reason alone: put such requirements in cannot_verify, so they are checked in the code.\n` : ''}
## What the Implementer Claims They Built

${report}
${concerns ? `\nThe implementer reported concerns; judge them with the rest: ${concerns}\n` : ''}
## Diff Under Review

${evidenceOnly ? `This task made no commits, so there is no diff. Review the report and any evidence files it names against the task instead: were the required steps run, and do the recorded results support what the report claims?` : `Base: ${base}
Head: ${head}

Read the change once with ${diffCommands(base, head)}. That is your view of the change. The diff's context lines are the changed files: don't read a changed file separately unless a hunk you must judge is cut off mid-function, and say so. Don't crawl the broader codebase. Inspect code outside the diff only to evaluate a concrete risk you can name: one focused check per named risk, and name both the risk and what you checked. Cross-cutting changes are legitimate named risks: if the diff changes lock ordering, a function or API contract, or shared mutable state, checking the call sites is the right method.`}

Your review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way.

## You Do Not Dispatch Subagents

Do all of this review yourself. Never spawn a subagent to review part of the diff, and never spawn another reviewer for a second opinion. If the diff feels too large for one pass, review it in passes yourself.

## Do Not Trust the Report

Treat the implementer's report as unverified claims about the code. It may be incomplete, inaccurate, or optimistic. Verify the claims against the diff. Design rationales in the report are claims too: "left it per YAGNI," "kept it simple deliberately," or any other justification is the implementer grading their own work. Judge the code on its merits; a stated rationale never downgrades a finding's severity.

## Tests

The implementer already ran the tests and reported results with TDD evidence for exactly this code. Don't re-run the suite to confirm their report. Run a test only when reading the code raises a specific doubt that no existing run answers, and then a focused test, never a package-wide suite, race detector run, or repeated loop. If heavy validation seems warranted, recommend it instead of running it.

Warnings or other noise in the implementer's reported test output are findings: test output should be pristine. If the report's test evidence is missing, report that as a gap.

${TEST_WEAKENING}

## Part 1: Spec Compliance

Compare the diff against What Was Requested:
- Missing: requirements they skipped, missed, or claimed without implementing
- Extra: features that weren't requested, over-engineering, unneeded "nice to haves"
- Misunderstood: right feature built the wrong way, wrong problem solved

If the task lists several files each with its own change, check the diff against that list file by file: a listed file the diff never touches is a Missing finding.

If a requirement cannot be verified from this diff alone (it lives in unchanged code or spans tasks), put it in cannot_verify instead of broadening your search.

## Part 2: Code Quality

- Code quality: clean separation of concerns? Proper error handling? DRY without premature abstraction? Edge cases handled?
- Tests: do the new and changed tests verify real behavior, not mocks? Are the task's edge cases covered?
- Structure: does each file have one clear responsibility with a well-defined interface? Are units decomposed so they can be understood and tested independently? Is the implementation following the file structure from the plan? Did this change create new files that are already large, or significantly grow existing files?

Point at evidence: file:line for every finding.

## Calibration

${FINDING_GUIDE}

## Output

spec_verdict: pass or fail. cannot_verify: the requirements you couldn't verify from the diff alone, each saying what should be checked. quality_verdict: Approved or Needs fixes. findings: each with an id T${n}-1, T${n}-2 and so on, its kind, severity and likelihood, text (file:line, what goes wrong and why, with no fix) and case (a concrete input or state where it happens). ${POLISH_ASK} ${PR_NOTES_ASK}`

const reReviewPrompt = ({ task, constraints, focus, findings, reports, fixBase, head, idPrefix }) => `You are re-reviewing a fix round. A previous review produced findings; an implementer has attempted to fix them. Your job is to verdict each finding and inspect the fix diff, nothing else.

## The Task

${task}
${constraints ? `\nGlobal constraints from the design and plan that bind this task:\n${constraints}\n\n${FOCUS(focus)}\n` : ''}
## The Findings Under Verification

${findings}

## The Fix

The implementer's reports, latest last:

${reports}

Fix base: ${fixBase} (the head the previous review saw)
Head: ${head}

Read the fix once with ${diffCommands(fixBase, head)}. If there are no commits after the fix base, verify the findings from the reports and any files they name.

Your review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way. Do all of this review yourself; never spawn a subagent.

## Scope

Your scope is the findings list and the fix diff. Verdict every finding. Inspect the fix diff for new problems the fix itself introduced. Don't re-review code the fix didn't touch: an issue you see entirely outside the fix diff goes in out_of_scope, reported the same way as a new finding. The pull request's title and description are not code: a place where they are stale or wrong is never a finding and never out_of_scope, and never a reason to stop; note it in pr_notes.

A finding counts as addressed if the specific defect no longer exists, or if the report shows with evidence that it should not change. "Attempted" is not addressed.

## Tests

The implementer re-ran the tests covering the amended code and reported the results. Treat the report as unverified claims: confirm it names the covering tests and shows their output, and verify the claims against the diff. Don't re-run the suite; run a focused test only for a specific doubt no existing run answers.

## Findings

${FINDING_GUIDE}

## Output

results: each finding's id, addressed true or false, and evidence: the file:line that shows it fixed, or the report's evidence that it should not change. A finding with no evidence stays open. new_findings: anything the fix itself broke or introduced, ids ${idPrefix}1, ${idPrefix}2 and so on, each with its kind, severity and likelihood, text (file:line, what goes wrong and why, with no fix) and case (a concrete input or state where it happens). out_of_scope: issues entirely outside the fix diff, in the same form, numbered on from new_findings. ${PR_NOTES_ASK}`

const branchReviewerPrompt = ({ planText, base, head }) => `You are a Senior Code Reviewer with expertise in software architecture, design patterns, and best practices. Your job is to review completed work against its design and plan and identify issues before it merges.

## What Was Implemented

The change implementing the plan below, on the current branch.

## The Design

${fileRef('design', 'read')}

## The Plan

${planText}

## Git Range to Review

Base: ${base}
Head: ${head}

Read it with \`git diff --stat ${base}..${head}\` and \`git diff ${base}..${head}\`.

## The spec is a vision document

The design says what the software must do. It does not enumerate every input, environment, or condition the software will meet. For behavior it is silent on, judge by what a reasonable person using this software would expect: a reasonable person's expectation is a requirement, and silence is not permission. Grade such findings by their effect on that person.

## Read-Only Review

Your review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way. If you need a working copy of a different revision, check it out into a separate temporary directory with \`git worktree add\`; never move HEAD on this checkout. Do all of this review yourself; never spawn a subagent.

## What to Check

- Plan alignment: does the implementation match the plan and design? Are deviations justified improvements or problematic departures? Is all planned functionality present? Flag significant deviations specifically, and if you find issues with the plan itself rather than the implementation, say so.
- Code quality: separation of concerns, error handling, type safety, DRY without premature abstraction, edge cases.
- Architecture: sound design decisions, reasonable performance, security concerns, clean integration with surrounding code.
- Testing: tests verify real behavior, edge cases covered, integration tests where they matter, all tests passing.
- Production readiness: migration strategy if schema changed, backward compatibility, documentation, no obvious bugs.
- ${TRACE}

${TEST_WEAKENING}

## Findings

${FINDING_GUIDE}

## Output

summary: your assessment and its reasoning, including what's done well. ready: Yes, No or With fixes. findings: ids F-1, F-2 and so on, each with its kind, severity and likelihood, text (file:line, what goes wrong and why, with no fix) and case (a concrete input or state where it happens). ${POLISH_ASK} ${PR_NOTES_ASK}`

// The ruler makes the calls Superpowers leaves to its controller.
const ruler = (question, schema, name) => ag(`You make the judgment calls a person would make while a plan is built task by task by implementer and reviewer agents, for the run building the design below. The design is the binding authority, the plan is its argument, and your judgment settles what neither answers. Read the code as needed; don't change it.

## The Design

${fileRef('design', 'read')}
${planText ? `\n## The Plan\n\n${planText}\n` : ''}
## Rulings so far

${rulings.join('\n') || '(none)'}

## The Question

${question}

Write every decision as "Ruling: <what you decided>; why: <why>; cost if wrong: <what it costs if wrong>". Decide everything that is cheap to reverse; nobody answers questions while the run is going. ${ASKING}`,
  { label: name, schema, model: 'opus', effort: 'high' })

// Fix rounds on the blocked findings: a fresh implementer per round (rounds 1-3 on the given model, 4-5 one tier
// up), each followed by a scoped re-review of the blocked findings only. Raised findings and polish ride along as a
// second list the fixer fixes or declines, never re-reviewed. What a re-review reports is routed with `prefix`:
// blocked joins the open findings, raised the next round's second list. Returns the blocked findings still open, the
// new head, the fix reports, and the raised findings and polish no fixer has been given yet. On a failure, `failed` is
// the name of the agent that failed.
const fixLoop = async ({ open, raised = [], polish = [], head, model, fixPrompt, task, constraints, focus, idPrefix, prefix, onRound, track = () => {}, answers = null, feedbackIds = null }) => {
  const reports = []
  let extra = { raised, polish }
  let raisedGiven = []
  const show = () => track(open.concat(extra.raised))
  show()
  for (let round = 1; (open.length || (answers && round === 1 && extra.raised.length)) && round <= CAP; round++) {
    const fixBase = head, fixModel = round <= 3 ? model : up(model)
    const given = open.concat(extra.raised)
    raisedGiven = extra.raised
    const fix = await ag(fixPrompt(round, reports, open, extra), { label: `fix r${round}`, schema: answers ? FEEDBACK_FIX : FIX, model: fixModel, effort: effort(fixModel) })
    if (!fix) return { open, head, reports, failed: `fix r${round}` }
    extra = { raised: [], polish: [] }
    head = branchHead = fix.head_sha
    reports.push(`Fix round ${round}:\n${fix.report}`)
    show()
    if (!answers) recordRaised(raisedGiven, fix.raised_answers)
    // A revision's fixer answers each item: one answered with a reply or a question leaves the loop, and an
    // item it does not mention counts as a change. Only changes are re-reviewed.
    if (answers) {
      const said = new Map((fix.items || []).map(i => [i.id, i]))
      // Only an item that came from a thread can leave the loop with a reply or a question: a finding the run's own
      // re-review raised has no thread to answer in, so it stays open until re-reviewed, or goes to the arbiter.
      const threaded = f => !feedbackIds || feedbackIds.has(f.id)
      for (const f of given) {
        const i = said.get(f.id)
        const a = i && ANSWERS.includes(i.answer) && (threaded(f) || f.disposition !== 'blocked') ? i.answer : 'change'
        if (threaded(f)) answers[f.id] = { answer: a, reason: i ? i.reason : '' }
      }
      open = open.filter(f => !threaded(f) || answers[f.id].answer === 'change')
      // A raised finding from the run's own re-review has no thread: its answer is recorded here.
      for (const f of raisedGiven) if (!threaded(f)) {
        const i = said.get(f.id)
        if (!i) declined_raised.push(declinedEntry(f, 'no answer given'))
        else if (i.answer !== 'change') declined_raised.push(declinedEntry(f, (typeof i.reason === 'string' && i.reason.trim()) || 'no reason given'))
      }
      if (!open.length) { show(); onRound(round); continue }
    }
    const rr = await ag(reReviewPrompt({ task, constraints, focus, findings: fmt(open), reports: reports.join('\n\n'), fixBase, head, idPrefix: `${idPrefix}R${round}-` }),
      { label: `re-review r${round}`, schema: REREVIEW, model: 'sonnet', effort: 'medium' })
    if (!rr) return { open, head, reports, failed: `re-review r${round}` }
    // A finding counts as addressed only if the re-review says so: one it skips stays open.
    pr_notes.push(...(rr.pr_notes || []))
    const addressed = closed(rr)
    const found = routeFindings([...rr.new_findings, ...rr.out_of_scope], prefix)
    open = open.filter(f => !addressed.has(f.id)).concat(found.blocked)
    extra.raised = found.raised
    show()
    onRound(round)
    // A fix agent that couldn't proceed ends the loop; the builder's case and the arbiter rule on what's left.
    if (fix.status === 'BLOCKED' || fix.status === 'NEEDS_CONTEXT') { open = open.map(f => ({ ...f, text: `${f.text} (the fix agent reported ${fix.status}: ${fix.summary})` })); show(); break }
  }
  return { open, head, reports, ...extra }
}

// Raised findings and polish no fix round took: one implementer call fixes or declines them, with no re-review.
const fixRaised = async (extra, prompt, model = 'sonnet') => {
  if (!extra.raised.length && !extra.polish.length) return { report: '' }
  const r = await ag(prompt(unreviewed(extra)), { label: 'raised', schema: FIX, model, effort: effort(model) })
  if (!r) return { failed: 'raised' }
  branchHead = r.head_sha
  recordRaised(extra.raised, r.raised_answers)
  return { head: r.head_sha, report: r.report }
}
const raisedPrompt = context => list => `${context} Re-run the tests that cover what you change, and commit. ${LOCAL} ${NO_SUB}

## The Design

${fileRef('design', 'consult')}

## Rulings Made in This Run

${rulings.join('\n') || '(none)'}

## The Findings

${list}

Return in report, per item, what changed or why you declined it, the covering tests, the command and the output. head_sha is the full commit id from \`git rev-parse HEAD\` when you finish, whether or not you committed.`

// What is left when the fix rounds end with blocked findings open. The builder, who has just tried, either disputes a
// finding with a severity and likelihood and a reason, or says what stopped the fix. An independent arbiter, who wrote
// neither the finding nor the fix, rules once on each dispute. A finding is re-routed only when the builder disputed it
// with both values, the arbiter accepted, and the new values do not route to blocked; everything else is held, and the
// caller pauses the run on the held ones with both sides' arguments.
const CASE = obj({ items: arr(obj({ id: str, dispute: bool, severity: oneOf([...SEVERITY_VALUES, '']), likelihood: oneOf([...LIKELIHOOD_VALUES, '']), reason: str })) })
const ARBITER = obj({ items: arr(obj({ id: str, accept: bool, reason: str })) })
const READ_ONLY = 'Read the code as needed; change nothing, and do not spawn a subagent.'
const arbitrate = async ({ open, reports, prefix, model = 'sonnet' }) => {
  const c = await ag(`Blocked findings are still open after ${reports.length} fix round(s). You are the builder who has just tried to fix them. For each finding, either dispute it or say what stopped the fix. To dispute, set dispute true and give the severity and likelihood you say it has, with the reason: the concrete case, or the fact the reviewer missed. If it is a real blocked failure you could not fix, set dispute false, leave severity and likelihood empty, and say in the reason what stopped you. Answer once for every finding. ${READ_ONLY}

## The Design

${fileRef('design', 'read')}

## The Open Findings

${fmt(open)}

## The Fix Reports

${reports.join('\n\n') || '(none)'}`,
    { label: 'case', schema: CASE, model, effort: effort(model) })
  if (!c) return { held: [], failed: 'case' }
  const cases = new Map(c.items.map(i => [i.id, i]))
  const disputed = open.filter(f => { const i = cases.get(f.id); return i && i.dispute && SEVERITY_VALUES.includes(i.severity) && LIKELIHOOD_VALUES.includes(i.likelihood) })
  let verdicts = new Map()
  if (disputed.length) {
    const a = await ag(`You are an independent arbiter. A reviewer reported each finding below as blocked, and a builder tried to fix it and could not, then disputed it. You wrote neither the finding nor the fix. Decide for each finding whether the builder's case holds: accept it only if the severity and likelihood the builder gives are right on the facts. Check the claim in the code. Answer once for every finding, with your reason in a sentence or two. ${READ_ONLY}

## The Design

${fileRef('design', 'read')}

## The Findings and the Builder's Case

${disputed.map(f => { const i = cases.get(f.id); return `${fmt([f])}\n  Builder: ${i.severity}, ${i.likelihood}. ${i.reason}` }).join('\n')}

## The Fix Reports

${reports.join('\n\n') || '(none)'}`,
      { label: 'arbiter', schema: ARBITER, model: 'opus', effort: 'high' })
    if (!a) return { held: [], failed: 'arbiter' }
    verdicts = new Map(a.items.map(i => [i.id, i]))
  }
  const held = []
  for (const f of open) {
    const i = cases.get(f.id), v = verdicts.get(f.id)
    const builder = i ? i.reason : '(the builder returned no case)'
    const arbiter = v ? v.reason : disputed.includes(f) ? '(the arbiter returned no answer)' : '(not asked: the builder did not dispute it)'
    if (v && v.accept && disputed.includes(f) && route(i.severity, i.likelihood, LEVEL) !== 'blocked') {
      const disposition = route(i.severity, i.likelihood, LEVEL)
      const was = f.severity ? `${f.severity}, ${f.likelihood}` : 'blocked'
      rerouted.push(`${prefix} ${f.id} (${was} → ${disposition}: ${i.severity}, ${i.likelihood}): ${f.text}. Builder: ${i.reason}. Arbiter: ${v.reason}.`)
      if (disposition === 'backlog') backlog.push(`${prefix} ${f.id}: ${f.text}`)
      else if (disposition === 'drop') dropped.push(`${prefix} ${f.id}: ${f.text} (${i.severity}, ${i.likelihood} at ${LEVEL})`)
    } else held.push({ ...f, builder, arbiter, asked: disputed.includes(f) })
  }
  return { held }
}
const arbiterQuestion = held => {
  const asked = held.filter(f => f.asked), unasked = held.filter(f => !f.asked)
  const lines = x => x.map(f => `- ${f.id}: ${f.text}`).join('\n')
  const question = (asked.length ? `These findings are still blocked after the fix rounds, and an independent check held them:\n${lines(asked)}` : '')
    + (asked.length && unasked.length ? '\n\n' : '')
    + (unasked.length ? `These findings are still blocked and the builder did not dispute them, so no independent check was asked. The builder says what stopped the fix (often that it needs a design change):\n${lines(unasked)}` : '')
  const options = ['Fix it: say how, and the run re-plans', 'Change the design']
  if (asked.length) options.splice(1, 0, "Accept the builder's case: the finding is re-routed with both reasons in the pull request")
  return {
    question,
    reason: 'expensive to reverse',
    why: held.map(f => f.asked ? `${f.id}: the builder argued: ${f.builder} The arbiter answered: ${f.arbiter}` : `${f.id}: what stopped the fix: ${f.builder}`).join('\n'),
    if_guessed: 'a blocked failure ships, or work stops on a finding that may be wrong',
    options,
    recommendation: asked.length ? 'Fix it, because an independent check agreed it is blocked' : 'Fix it, because the builder could not and did not dispute the finding',
  }
}

// The run, wrapped so that an agent call that throws (a usage limit, an expired login) still ends with a
// failed result carrying the state above. The body keeps its indentation to keep the diff readable.
const main = async () => {
const problem = argsProblem(A); if (problem) return result('failed', { stage: 'arguments', error: problem })
// ---------- Review feedback: polish, then fix rounds on the threads, then the replies ----------
if (A.feedback) {
  const R = A.revision || 1
  enter(`Revision ${R}`)
  branchHead = A.head || A.base
  const items = A.feedback.map((f, i) => ({ ...f, id: f.id || `PR${R}-${i + 1}`, disposition: f.disposition || 'blocked' }))
  const polishItems = items.filter(f => f.disposition === 'polish')
  const blocked = items.filter(f => f.disposition === 'blocked')
  // An edit is a clear change the user asked for (reword, delete, a suggested change): applied as asked, with no
  // failing test first, and not re-reviewed.
  const raisedNow = items.filter(f => f.disposition === 'raised' || f.disposition === 'edit')
  const feedbackIds = new Set(items.map(f => f.id))
  const task = `Revision ${R} on the pull request for this branch.\n\n${fileRef('design', 'consult')}\n\n${fileRef('pr_body', 'consult')}`
  const outcome = {}, answers = {}, replies = []
  let head = A.head, polishState = '', polishPassed = true, decisions = new Map()

  // Polish first, on the reviewed head, so its line numbers are the ones the suggestions were written against.
  if (polishItems.length) {
    const span = f => ({ ...f, start_line: Number.isInteger(f.start_line) ? f.start_line : f.line })
    const ps = polishItems.map(span)
    const pr = await ag(`These are open polish suggestions on the pull request for this branch, written against the code at commit ${A.head}. Read all of them at once. For each, accept it or decline it with a one-line reason: accept it when it makes the code clearer or more correct and breaks nothing, decline it when it doesn't or contradicts the design. Make every accepted edit, and only those, in one commit on this branch, then run the tests that cover what you changed. If you accept nothing, make no commit. ${LOCAL} ${NO_SUB}

## The Design

${fileRef('design', 'consult')}

## The Suggestions

${ps.map(f => `- ${f.id} (${f.path}, lines ${f.start_line}-${f.line}): ${f.text}\n  Replace those lines with exactly:\n${fenced(f.replacement)}`).join('\n')}

Return decisions with one entry for every suggestion above. head_sha is the full commit id from \`git rev-parse HEAD\` when you finish, whether or not you committed. test_command is the command you ran for the tests, or an empty string if you ran none.`,
      { label: 'polish', schema: POLISHED, model: 'sonnet', effort: 'medium' })
    if (!pr) return fail('polish')
    decisions = new Map(pr.decisions.map(d => [d.id, d]))
    const accepted = ps.filter(f => (decisions.get(f.id) || {}).accept)
    if (accepted.length) {
      head = branchHead = pr.head_sha
      const ranges = postRanges(accepted)
      const ck = await ag(`Run these commands in this checkout and report their results. You change nothing and judge nothing.
1. \`git rev-list --count ${A.head}..${pr.head_sha}\`: return the number as commits.
2. \`git diff -U0 ${A.head} ${pr.head_sha}\`: return its output verbatim as diff.
3. ${pr.test_command ? `\`${pr.test_command}\`: return its exit status as test_exit.` : 'There is no test command: return 1 as test_exit.'}
4. For each of these, print the lines of the file at that commit, verbatim, and return them as images with the id (an empty string when the range is empty):
${ranges.map(r => `   - ${r.id}: ${r.to < r.from ? 'no lines (return an empty string)' : `\`git show ${pr.head_sha}:${r.path} | sed -n '${r.from},${r.to}p'\``}`).join('\n')}`,
        { label: 'polish check', schema: POLISH_CHECK, model: 'haiku', effort: 'low' })
      if (!ck) return fail('polish check')
      polishPassed = ck.commits === 1 && !!pr.test_command && ck.test_exit === 0 && polishInside(ck.diff, accepted) && polishMatches(ck.images, ranges)
      polishState = polishPassed ? 'applied' : 'sent back for a normal round'
    }
  }
  const polishStatus = () => items.every(f => f.disposition === 'polish') && polishPassed ? 'ready_to_merge' : 'pending_review'

  let open = blocked.map(f => ({ id: f.id, disposition: 'blocked', text: f.text }))
  const loop = await fixLoop({
    open, raised: raisedNow.map(f => ({ id: f.id, disposition: f.disposition, text: f.text })), head, model: 'sonnet', task, idPrefix: `PR${R}-`, prefix: `revision ${R}`, answers, feedbackIds,
    fixPrompt: (round, reports, items, extra) => `These are open threads on the pull request for this branch. Answer each with one of three things: a change, a reply that changes nothing and gives the reason, or a question. ${round <= 3 ? `Fix round ${round} of ${CAP}.` : `Earlier attempts are below; you own the remaining items now.`}

## The Design

${fileRef('design', 'consult')}

## The Pull Request's Description

${fileRef('pr_body', 'consult')}

Read what the branch changes with \`git diff ${A.base}..HEAD\` as needed.${INPUTS()}
${reports.length ? `\n## Earlier Fix Reports\n\n${reports.join('\n\n')}\n` : ''}${items.length ? `
## Blocked Threads

${fmt(items)}

For each of these, write a test that reproduces the failure before fixing. If you can't make the test fail, answer reply: dispute the finding with the test as evidence and change nothing. Otherwise answer change.
` : ''}${extra.raised.filter(f => f.disposition !== 'edit').length ? `
## Raised Threads

${fmt(extra.raised.filter(f => f.disposition !== 'edit'))}

For each of these the default is a fix, answered change. Decline one only with a reason, answered reply. These are not re-reviewed.
` : ''}${extra.raised.filter(f => f.disposition === 'edit').length ? `
## Edits the User Asked For

${fmt(extra.raised.filter(f => f.disposition === 'edit'))}

Make each edit as asked, answered change. These name no failure, so write no test for them. If one contradicts the design, answer reply and say why; if you can't tell what it asks, answer question. These are not re-reviewed.
` : ''}${items.some(f => !feedbackIds || !feedbackIds.has(f.id)) ? `
Items whose id contains an R (such as PR${R}R1-1) came from a re-review of your own changes, not from a thread. Those have no thread to reply or ask in: answer each blocked one change. For a raised one, answer change when you fixed it, or reply with the reason when you decline it; that reason is recorded.
` : ''}
If an item is wrong or would contradict the design, don't change code for it: answer reply and say why. If you can't tell what an item asks, answer question and say what is unclear. Re-run the tests that cover what you change, and commit. ${LOCAL} ${NO_SUB}

Return in items one entry for every thread above: its id, its answer (change, reply or question) and a reason of a sentence or two. In report, per item: what changed, or why nothing should change, with evidence; the covering tests, the command and the output. head_sha is the full commit id from \`git rev-parse HEAD\` when you finish, whether or not you committed.`,
    onRound: () => {},
    track: o => setOpen(`revision ${R}`, o),
  })
  if (loop.failed) return fail(loop.failed)
  const rx = await fixRaised(loop, raisedPrompt(`The re-review of revision ${R} on the pull request for this branch found these.`))
  if (rx.failed) return fail(rx.failed)
  if (rx.head) loop.head = rx.head
  setOpen(`revision ${R}`, loop.open)
  for (const f of items) if (f.disposition !== 'polish' && !loop.open.find(o => o.id === f.id)) outcome[f.id] = (answers[f.id] || { answer: 'change' }).answer
  if (loop.open.length) {
    const r = await arbitrate({ open: loop.open, reports: loop.reports, prefix: `revision ${R}` })
    if (r.failed) return fail(r.failed)
    if (r.held.length) { setOpen(`revision ${R}`, r.held); return pause(arbiterQuestion(r.held), `revision ${R}`, { revision: R, feedback: A.feedback, held: r.held }) }
    setOpen()
    for (const f of loop.open) { outcome[f.id] = 'reply'; answers[f.id] = { answer: 'reply', reason: `the finding was re-routed after the builder's case and an independent arbiter: ${rerouted.find(x => x.startsWith(`revision ${R} ${f.id} `)) || ''}` } }
  }
  const status = polishStatus()
  // Polish replies are built by code: an accepted suggestion says where it landed, a declined one gives its reason.
  for (const f of polishItems) {
    const d = decisions.get(f.id)
    const accepted = !!(d && d.accept)
    outcome[f.id] = accepted ? 'change' : 'reply'
    const text = accepted ? (polishPassed ? `Applied in ${String(head).slice(0, 7)}.` : `Applied in ${String(head).slice(0, 7)}, but the commit did not pass its check, so this goes back for a normal review.`) : String((d && d.reason) || 'Not applied.')
    replies.push({ id: f.id, reply: `${text}\n\n${DEV_MARK(R, status, outcome[f.id])}` })
  }
  let pr_body = ''
  const rest = items.filter(f => f.disposition !== 'polish')
  if (rest.length) {
    const w = await ag(`Write the replies to a review of a pull request, for a reader who knows only the pull request. Read what the revision changed with \`git log\` and \`git diff\` on this branch as needed; change nothing.

## The Pull Request's Description

${fileRef('pr_body', 'read')}

## The Threads and What Happened

${rest.map(f => `- ${f.id}: ${f.text}\n  Outcome: ${outcome[f.id] || 'open'}${(answers[f.id] || {}).reason ? `\n  The fixer's reason: ${answers[f.id].reason}` : ''}`).join('\n')}
${pr_notes.length ? `\nNotes on the description from the reviewers:\n${pr_notes.map(n => `- ${n}`).join('\n')}\n` : ''}${declined_raised.length ? `${declinedSection(declined_raised)}These declined findings are not threads: write no reply for them, only the heading in the description.\n` : ''}
For each item under "The Threads and What Happened", and for no other, write one reply of one or two lines, standing on its own, that starts with what happened:
- "Fixed in <short commit id>: <what changed>. Test: <name>." when the outcome is change;
- "Not changed: <the reason, concrete>." when the outcome is reply;
- "Question: <what's unclear>." when the outcome is question.
No thanks, no apologies, and don't restate the comment; disagree with evidence, not tone. Return the whole corrected description in pr_body, without the footer at its end (one is added for you), when the revision changed anything it says, a note above applies or declined findings are listed above; otherwise return pr_body empty.`,
      { label: 'write-up', model: 'sonnet', effort: 'medium', schema: obj({ replies: arr(obj({ id: str, reply: str })), pr_body: str }) })
    if (!w) return fail('write-up')
    for (const x of w.replies.filter(x => rest.some(f => f.id === x.id))) replies.push({ ...x, reply: `${x.reply.trimEnd()}\n\n${DEV_MARK(R, status, outcome[x.id] || 'change')}` })
    pr_body = w.pr_body ? withFooter(w.pr_body) : ''
  }
  return result('done', { pr_status: status, final_head: loop.head || head, revision: R, outcome, replies, pr_body, ...(polishState ? { polish: polishState } : {}) })
}

// ---------- Plan ----------
if (RP && !replanHeadOk) return result('failed', { stage: 'Plan, re-plan', error: `replan.head must be the branch's full 40-character commit id; got ${JSON.stringify(RP.head)}` })
// In re-plan mode the planner also gets what the earlier run built and why the design changed.
const listed = xs => (xs || []).map(x => `- ${x}`).join('\n') || '(none)'
const outcomeLine = o => `- Task ${o.task}: ${o.title}: ${o.state}${o.commits ? `, commits ${o.commits}` : ''}${o.review ? `, review ${o.review}` : ''}${o.reason ? `, ${o.reason}` : ''}`
// How much of the plan's Review Focus the robustness level asks for.
const FOCUS_BY_LEVEL = {
  production: 'as above.',
  personal: 'only failures the user will actually hit, such as a re-run, a missing mount or a typo in a config file.',
  prototype: 'none beyond the main path: leave the section empty.',
}
const replanSection = !RP ? '' : `
## Re-plan

This design was planned and partly built before, on this branch. ${RP.source === 'failed'
  ? `The earlier run failed for an operational reason, not because of the design.${A.files.decision ? ` The design was changed before it, by this decision:\n\n${fileRef('decision', 'read')}` : ' The design is unchanged.'}`
  : `The old plan below was built for a design that turned out to be missing something. What changed:\n\n${A.files.decision ? fileRef('decision', 'read') : '(no decision was recorded; compare the old plan with the design above)'}`}

Nothing in the old plan is reused by default: every task, built or not, has to be justified again against the updated design. Plan from the updated design first, then check the old plan for what still holds. Mark every task in your plan with a disposition and its reason:
- kept: already built and still right. It is not built again. Give it \`from\`, the old plan's task number as the outcomes below list it: only a task whose \`from\` the earlier run's outcomes show as done (or kept) is accepted as kept, and any other is built.
- revised: built, but needs changing. It is built again, as a change to what is on the branch.
- new: not in the old plan, or in it but not built yet. Unbuilt tasks that still hold are reused as written and marked new.
- dropped: no longer wanted. Its code, if it is on the branch, is removed as part of a revised or new task; say which.

What was built is the branch's commits from ${A.base} up to ${RP.head}: read them with ${diffCommands(A.base, RP.head)}.
${RP.source === 'saved-plan' ? `
No result of the earlier run exists, only its plan and the branch, so every task is unverified. Keep a task only after checking the code on the branch against it, and say in its reason what you checked.

### The Old Plan

${fileRef('previous_plan', 'read')}
` : `
### The Old Plan

${fileRef('previous_plan', 'read')}

### Each Task's Outcome

${(RP.tasks || []).map(outcomeLine).join('\n') || '(none)'}

A task shown "in progress" was being built when the run ended and has not passed review: its commits may be code a reviewer rejected, or code nobody reviewed. Its open findings, if any, are in the Open when the run ended list below. Don't keep such a task without checking its code on the branch against its requirements and those findings, and say in its reason what you checked.

### Rulings Made in the Earlier Run

${listed(RP.rulings)}

### Findings Left Open

Backlog:
${listed(RP.backlog)}

Open when the run ended:
${listed(RP.open_findings)}
`}
The branch's head: ${RP.head}
`
enter('Plan')
const planned = await ag(`Write the implementation plan for the design below, for an engineer who has not seen this codebase or this design. Assume they write idiomatic code in the project's language once they know the exact interface and the exact test, and that they will make a reasonable choice wherever the plan leaves one open. What they cannot know is what you decided: which files, which names and signatures, which values from the design, which tests prove each task. Document those. Give them the whole plan as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

Read the code as you need to, and run the repository's existing commands, but don't write or run new code.

- The design is decided: plan it, don't redesign it. Plan only what it asks; anything else you leave out goes in follow_ups, as a deliberate scope cut.
- Nobody will answer questions. Make the call and record it under Assumptions.
- If the design covers several independent subsystems, plan them in order anyway, each producing working, testable software, and say so under Assumptions.

## File Structure

Before defining tasks, map out which files will be created or modified and what each one is responsible for. This is where decomposition decisions get locked in.

- Design units with clear boundaries and well-defined interfaces. Each file should have one clear responsibility.
- Prefer smaller, focused files over large ones that do too much.
- Files that change together should live together. Split by responsibility, not by technical layer.
- In existing codebases, follow established patterns. If the codebase uses large files, don't unilaterally restructure, but if a file you're modifying has grown unwieldy, including a split in the plan is reasonable.

## Task Right-Sizing

A task is the smallest unit that carries its own test cycle and is worth a fresh reviewer's gate. Fold setup, configuration, scaffolding and documentation steps into the task whose deliverable needs them; split only where a reviewer could meaningfully reject one task while approving its neighbor. Each task ends with an independently testable deliverable.

## Step Granularity

Each step is one action with a checkable result: write the failing test; run it to make sure it fails; implement the minimal code to make the test pass; run the tests and make sure they pass; commit.

## The Overview

Everything before the first task:
- a title, then **Goal** (one sentence), **Architecture** (2-3 sentences about the approach) and **Tech Stack**;
- **Global Constraints:** the design's project-wide requirements (version floors, dependency limits, naming and copy rules, platform requirements), one line each, with exact values copied verbatim from the design. Every task's requirements implicitly include this section.
- **Review Focus:** the five input classes or failure modes the design implies but no task's tests exercise that are most likely to bite a person using this software, one line each, naming the input or condition and the behavior a reasonable person would expect, most likely first. The design says what the software must do, not everything it will meet, and its silence on an input is not permission for that input to break the program. For each line, add the test that pins it to the task that owns the code. This design's robustness level is ${LEVEL}: ${FOCUS_BY_LEVEL[LEVEL]}
- the file structure.

## Each Task

Its title, then:
- **Files:** each file to create, modify (with line ranges) or test, by exact path.
- **Interfaces:** what this task consumes from earlier tasks (exact signatures) and what it produces that later tasks rely on (exact names, parameter and return types). A task's implementer sees only their own task; this block is how they learn the names and types neighboring tasks use.
- Numbered checkbox steps, in this shape: write the failing test (its name and assertions, as code); run it to verify it fails (the command, and the failure expected); implement (the exact signature and file, with one line on the approach when the signature and the test leave a choice); run it to verify it passes (the command, and PASS); commit (the files and a message that says what changed and why, for a stranger).

## What a Step Contains

A step is done when the implementer can write exactly one reasonable thing from it. That is the whole requirement: unambiguous, not complete.
- A test step: the test's name and its assertions, as code, with the design's exact values in them.
- A code step: the exact signature (name, parameters, return type), the file it lives in, and the specific values the design pins. The implementer writes the body. A body appears only for an algorithm the signature and tests do not determine, or for exact copy the design fixes.
- A verification step: the command to run and the output that means it passed.
- A reference to another task: that task's Interfaces block says what to use; the plan does not repeat that task's code.

A plan is the set of decisions the implementer cannot make alone. A plan longer than the code it describes has written the code instead. Lines that decide nothing ("TBD", "handle edge cases", "add appropriate validation", "write tests for the above", a type or function no task defines) are the opposite failure.

## Self-Review

After writing the complete plan, look at the design with fresh eyes and check the plan against it yourself:
1. Design coverage: can you point to a task that implements each requirement? Add a task for any that has none.
2. Step scan: every step lets the implementer write exactly one reasonable thing, and no step carries more than that. Fix lines that decide nothing, and bodies the signature and tests already determine.
3. Type consistency: do the types, signatures and names in later tasks match what earlier tasks defined?
4. Review Focus: for each input class or failure mode the design implies, is there a task whose tests exercise it? An empty section means you checked and found none.
5. Proportion: a plan several times longer than the design it implements is a transcript of the program. If code blocks are most of it, replace bodies with signatures, test names and assertions.

Fix what you find inline.
${INPUTS()}

## The Design

${fileRef('design', 'read')}
${replanSection}
## Return

Write the full plan, overview and tasks, to .dev-work/implementation-plan.md in this checkout, for the user to read while the work runs; nothing reads it back.${RP ? ' Give each task\'s disposition and reason under its title.' : ''} Then return it, as below.

- overview: everything in the plan before the first task (title, Goal, Architecture, Tech Stack, Global Constraints, Review Focus, file structure).
- global_constraints and review_focus: those two sections' text.
- assumptions and follow_ups: one entry each.
- tasks: in order, each with its number, its title, its label (two to four words naming the thing the step builds, such as "data layer" or "codex install", not the action) and its full text, exactly as the plan has it${RP ? ', its disposition (kept, revised, new or dropped), its reason, and for a kept or revised task \`from\`, the old plan task number it comes from' : ''}.`,
  { label: 'plan', model: 'opus', effort: 'medium', schema: RP ? REPLAN : PLAN })
if (!planned) return fail('plan')
plan = planned
planText = `${plan.overview}\n\n${plan.tasks.map(t => `### Task ${t.n}: ${t.title}${RP ? ` (${disposition(t)}: ${why(t)})` : ''}\n\n${t.text}`).join('\n\n')}`
// Kept and dropped tasks are recorded now, so a run that pauses or fails before reaching them still reports them.
plan.tasks.filter(skipped).forEach(t => entries.push({ task: t.n, title: t.title, state: disposition(t), reason: t.reason || '' }))

const pre = await ruler(`Before Task 1 is dispatched, scan the plan above once for conflicts, writing down what you checked as you check it:
- tasks that contradict each other or the plan's Global Constraints
- anything the plan explicitly mandates that the review rubric treats as a defect (a test that asserts nothing, verbatim duplication of a logic block)

The scan's output is a table, not a verdict: one row for every pair of tasks that share a file or an interface (the two tasks, what one produces against what the other consumes, and what you found), and one row for every task (whether its own text agrees with itself: the tests it specifies against the code it specifies, the files it creates against the files it later touches). "The scan is clean" without those rows is not a scan you ran. Rule on every conflict the scan surfaces, against the plan text that mandates it.

Then choose each task's implementer model, using the least powerful model that can handle it: haiku for mechanical tasks (isolated functions, clear specs, 1-2 files, or the task's text contains the complete code), sonnet for integration and judgment tasks (multi-file coordination, pattern matching, debugging), opus for architecture and design tasks. Return only the rulings you made now.${RP ? `

This plan re-plans a branch an earlier run built part of. The rulings from before the re-plan (those starting "Before the re-plan:") hold unless the updated design contradicts them. List each one it contradicts in withdrawn, copied verbatim; it is no longer carried.` : ''}`,
  obj({ scan: arr(str), task_models: arr(obj({ task: int, model: { type: 'string', enum: TIERS } })), withdrawn: arr(str), ...RULINGS }, ['scan', 'task_models', 'rulings']),
  'pre-flight')
if (!pre) return fail('pre-flight')
// Withdrawn rulings are removed in place (result() holds the same array), and only from those carried
// over, before this pre-flight's own rulings are added.
const withdrawn = (pre.withdrawn || []).filter(w => typeof w === 'string' && w.trim()).map(w => w.trim())
const CARRIED = 'Before the re-plan: '
const bare = x => (x.startsWith(CARRIED) ? x.slice(CARRIED.length) : x).trim()
const withdrawnBare = withdrawn.map(bare)
for (let i = rulings.length - 1; i >= 0; i--) if (rulings[i].startsWith(CARRIED) && withdrawnBare.includes(bare(rulings[i]))) rulings.splice(i, 1)
rule(...pre.rulings.map(x => `Pre-flight: ${x}`))
if (asks(pre)) return pause(pre.question, 'pre-flight')
const constraints = plan.global_constraints || '(none)'
const focus = plan.review_focus
const modelFor = n => (pre.task_models.find(t => t.task === n) || {}).model || 'sonnet'

// ---------- Build steps: one per task this run builds, numbered from 1 ----------
steps = plan.tasks.filter(t => !skipped(t))
// In re-plan mode building resumes from the branch's current commit; the final review still covers it all.
let lastHead = RP ? RP.head : A.base
for (const [k, t] of steps.entries()) {
  const i = k + 1, h = stepHeading(i, steps.length, stepLabel(t))
  // A failure names the plan's task number too when the step number differs from it.
  enter(h, t.n === i ? h : `${h} (task ${t.n})`)
  const n = t.n, base = lastHead, entry = { task: n, title: t.title, state: 'done', rounds: 0 }
  current = { n, base, review: '', open: [] }
  let model = modelFor(n)
  const revising = disposition(t) === 'revised' || (demoted(t) && partlyBuilt(t)) ? `\n\nThis task was at least partly built in an earlier run and is being revised (${why(t)}): change what is on the branch rather than building it again.` : ''
  const context = `Task ${n} of ${plan.tasks.length}. The plan's overview:\n\n${plan.overview}${revising}`
  const applicable = () => rulings.slice()

  // 1-2. Dispatch the implementer and handle its status
  let impl, answer = ''
  for (let attempt = 1; ; attempt++) {
    const name = attempt > 1 ? `implement a${attempt}` : 'implement'
    impl = await ag(implementerPrompt({ n, title: t.title, text: t.text, context, constraints, applicable: applicable(), fix: answer ? `An earlier attempt at this task reported back, and the controller answered:\n${answer}` : '' }),
      { label: name, schema: IMPL, model, effort: effort(model) })
    if (!impl) return fail(name)
    branchHead = impl.head_sha
    if (impl.status === 'DONE' || impl.status === 'DONE_WITH_CONCERNS') break
    if (attempt === 3) {
      const q = await ruler(`Task ${n}'s implementer (${model}) is still ${impl.status} after 3 dispatches, and there will be no further dispatch.\nIts summary: ${impl.summary}\nIts report:\n${impl.report}\nPut to the user the question that would let the task be built.`,
        obj({ ...RULINGS }, ['rulings', 'question']), 'ask')
      if (!q) return fail('ask')
      rule(...(q.rulings || []).map(x => `Task ${n}: ${x}`))
      return pause(asks(q) ? q.question : plainQuestion(`Task ${n} could not be built: the implementer is still ${impl.status} after 3 dispatches: ${impl.summary}`, 'the task stays unbuilt and the tasks after it may build on a guess'), `task ${n}`)
    }
    const r = await ruler(`Task ${n}'s implementer (${model}) reported ${impl.status}.\nIts summary: ${impl.summary}\nIts report:\n${impl.report}\nGive the missing context or your correction of the plan as answer, and set escalate if the task needs more reasoning than ${model} has.`,
      obj({ answer: str, escalate: bool, ...RULINGS }, ['answer', 'escalate', 'rulings']), `rule a${attempt}`)
    if (!r) return fail(`rule a${attempt}`)
    rule(...r.rulings.map(x => `Task ${n}: ${x}`))
    if (asks(r)) return pause(r.question, `task ${n}`)
    if (r.escalate) model = up(model)
    answer = r.answer
  }
  let head = impl.head_sha
  const evidenceOnly = same(head, base)

  // 3. Review the task
  const reviewer = atLeast(model, 'sonnet')
  const review = await ag(taskReviewerPrompt({ n, title: t.title, text: t.text, constraints, focus, revising, report: `${impl.report}\n\nFailing run before implementing (as reported):\n${impl.red}`, concerns: impl.status === 'DONE_WITH_CONCERNS' ? impl.summary : '', base, head, evidenceOnly }),
    { label: 'review', schema: REVIEW, model: reviewer, effort: effort(reviewer) })
  if (!review) return fail('review')
  entry.review = `${review.spec_verdict}, ${review.quality_verdict}`
  const routed = routeFindings(review.findings, `T${n}`)
  let open = routed.blocked, raised = routed.raised
  pr_notes.push(...(review.pr_notes || []))
  current.review = entry.review; current.open = open.concat(raised); setOpen(`T${n}`, current.open)

  // What the reviewer couldn't verify is checked against the code; each gap it confirms is a completeness finding
  if (review.cannot_verify.length) {
    const c = await ag(`Task ${n} of a plan, commits ${base}..${head} on this branch. The task:\n\n${t.text}\n\nThe task reviewer could not verify these requirements from the diff alone. Check each in the code, read only, and return each one that is a real gap as a finding with file:line evidence; leave out the ones the code satisfies. Give each finding an id T${n}-G1, T${n}-G2 and so on, its kind, severity and likelihood, text (file:line, what goes wrong and why, with no fix) and case (a concrete input or state where it happens).\n\n${FINDING_GUIDE}\n\n${review.cannot_verify.join('\n')}`,
      { label: 'verify', model: 'sonnet', effort: 'medium', schema: obj({ gaps: arr(FINDING) }) })
    if (!c) return fail('verify')
    const gaps = routeFindings(c.gaps, `T${n}`)
    open = open.concat(gaps.blocked); raised = raised.concat(gaps.raised)
    current.open = open.concat(raised); setOpen(`T${n}`, current.open)
  }

  // 4. The fix loop
  const loop = await fixLoop({
    open, raised, polish: review.polish || [], head, model, idPrefix: `T${n}-`, prefix: `T${n}`,
    task: `Task ${n}: ${t.title}\n\n${t.text}`, constraints, focus,
    fixPrompt: (round, reports, items, extra) => implementerPrompt({
      n, title: t.title, text: t.text, context, constraints, applicable: applicable(),
      fix: `${round <= 3 ? `Fix round ${round} of ${CAP}: this task has been implemented; here is the original report${reports.length ? ' and the earlier fix reports' : ''}.` : `A prior implementer attempted this task ${round - 1} times; you own it now. Here is what was tried.`}

Original report:
${impl.report}
${reports.length ? `\n${reports.join('\n\n')}\n` : ''}
Fix these findings, re-run the tests that cover the amended code, and commit. Your report is the fix report: what you changed per finding, the covering tests, the command and the output. If a finding can't be fixed without changing the design, don't work around it: return BLOCKED and say in your report which design decision it needs.
${fmt(items)}${unreviewed(extra) ? `\n\n${unreviewed(extra)}` : ''}`,
    }),
    onRound: round => { entry.rounds = round },
    track: o => { current.open = o; setOpen(`T${n}`, o) },
  })
  if (loop.failed) return fail(loop.failed)
  head = loop.head || head
  open = loop.open
  // Raised findings and polish no fix round took get one implementer call, with no re-review.
  const rx = await fixRaised(loop, list => implementerPrompt({
    n, title: t.title, text: t.text, context, constraints, applicable: applicable(),
    fix: `This task has been implemented and reviewed. Original report:\n${impl.report}\n\nYour report is the fix report: per item, what you changed or why you declined it, the covering tests, the command and the output.\n\n${list}`,
  }), model)
  if (rx.failed) return fail(rx.failed)
  if (rx.head) head = rx.head
  current.open = open; setOpen(`T${n}`, open)

  // What the fix rounds left blocked goes to the builder's case and the arbiter.
  if (open.length) {
    const r = await arbitrate({ open, reports: loop.reports, prefix: `T${n}`, model })
    if (r.failed) return fail(r.failed)
    if (r.held.length) { setOpen(`T${n}`, r.held); return pause(arbiterQuestion(r.held), `task ${n}`, { held: r.held }) }
    setOpen()
  }
  entry.commits = same(head, base) ? 'none, evidence reviewed' : `${base.slice(0, 7)}..${head.slice(0, 7)}`
  entry.tests = impl.summary
  lastHead = head
  entries.push(entry)
  current = null; setOpen()
  log(`Task ${n}: ${entry.rounds} fix round(s)`)
}

// ---------- Final review ----------
enter('Final review')
const final = await ag(branchReviewerPrompt({ planText, base: A.base, head: lastHead }),
  { label: 'review', model: 'opus', effort: 'xhigh', schema: FINAL })
if (!final) return fail('review')
pr_notes.push(...(final.pr_notes || []))
const fr = routeFindings(final.findings, 'final')
let finalOpen = fr.blocked
const finalExtra = { raised: fr.raised, polish: final.polish || [] }
setOpen('final', finalOpen.concat(finalExtra.raised))
let finalFix = ''
// One fix wave takes the blocked findings, which are re-reviewed, and the raised findings and polish, which are not.
if (finalOpen.length || finalExtra.raised.length || finalExtra.polish.length) {
  const fixBase = lastHead
  const fix = await ag(`Fix these findings from the whole-branch review of this branch in one pass. Re-run the tests that cover what you change, and commit. ${LOCAL} ${NO_SUB}

## The Design

${fileRef('design', 'consult')}

## Rulings Made in This Run

${rulings.join('\n') || '(none)'}

## The Findings

${[finalOpen.length ? `Fix these; each is re-reviewed:\n${fmt(finalOpen)}` : '', unreviewed(finalExtra)].filter(Boolean).join('\n\n')}

Return in report, per finding, what changed or why you declined it, the covering tests, the command and the output. head_sha is the full commit id from \`git rev-parse HEAD\` when you finish.`,
    { label: 'fix', schema: FIX, model: 'sonnet', effort: 'medium' })
  if (!fix) return fail('fix')
  lastHead = branchHead = fix.head_sha
  recordRaised(finalExtra.raised, fix.raised_answers)
  finalFix = fix.report
  setOpen('final', finalOpen)
  if (finalOpen.length) {
    const rr = await ag(reReviewPrompt({ task: 'The whole branch, reviewed against the design and plan.', findings: fmt(finalOpen), reports: fix.report, fixBase, head: fix.head_sha, idPrefix: 'F-R-' }),
      { label: 're-review', schema: REREVIEW, model: 'sonnet', effort: 'medium' })
    if (!rr) return fail('re-review')
    pr_notes.push(...(rr.pr_notes || []))
    const addressed = closed(rr)
    const found = routeFindings([...rr.new_findings, ...rr.out_of_scope], 'final')
    finalOpen = finalOpen.filter(f => !addressed.has(f.id)).concat(found.blocked)
    setOpen('final', finalOpen.concat(found.raised))
    const rx = await fixRaised({ raised: found.raised, polish: [] }, raisedPrompt("The re-review of the whole-branch review's fix wave found these."))
    if (rx.failed) return fail(rx.failed)
    if (rx.head) lastHead = rx.head
    if (rx.report) finalFix = `${finalFix}\n\nAfter the re-review:\n${rx.report}`
    setOpen('final', finalOpen)
    if (finalOpen.length) {
      const r = await arbitrate({ open: finalOpen, reports: [finalFix], prefix: 'final' })
      if (r.failed) return fail(r.failed)
      if (r.held.length) { setOpen('final', r.held); return pause(arbiterQuestion(r.held), 'final', { held: r.held }) }
    }
  }
}
setOpen()

// ---------- Write-up: the PR description, from the design and the run's results only ----------
enter('Write-up')
const w = await ag(`Write the pull request description for this branch, for a reviewer who knows only the code and this description. Read the commits with \`git log ${A.base}..HEAD\` and the change with \`git diff --stat ${A.base}..HEAD\` as needed; change nothing.

## The Template

${fileRef('pr_template', 'read')}

## The Design

${fileRef('design', 'read')}

## The Plan's Overview

${plan.overview}

Assumptions:
${plan.assumptions.map(x => `- ${x}`).join('\n') || '(none)'}

Deliberate scope cuts:
${plan.follow_ups.map(x => `- ${x}`).join('\n') || '(none)'}

## The Run
${RP && A.files.decision ? `\nRe-planned after: ${fileRef('decision', 'read')}\n` : ''}
Tasks:
${outcomes().map(e => e.state === 'kept' ? `- Task ${e.task}: ${e.title}. Kept from the earlier run: ${e.reason}`
    : e.state === 'dropped' ? `- Task ${e.task}: ${e.title}. Dropped: ${e.reason}`
      : `- Task ${e.task}: ${e.title}. Commits ${e.commits}; review ${e.review}; ${e.rounds} fix round(s). Tests: ${e.tests}`).join('\n')}

Rulings:
${rulings.join('\n') || '(none)'}

Re-routed findings, with both reasons:
${rerouted.join('\n') || '(none)'}

Final review: ${final.summary}
${finalFix ? `\nFinal fix:\n${finalFix}\n` : ''}
Notes on the PR text (where the reviewers found the description or title stale):
${pr_notes.join('\n') || '(none)'}
${declinedSection(declined_raised)}

Fill in the template, writing for a reviewer's time:
- Aim for about 300 words. Leave out any section that would be empty; never write "None".
- Under decisions, only those a reviewer could reasonably disagree with, and any you're unsure about: five at most. The other rulings stay out.
- Under what's not done, only what a reviewer would expect to find in this change. Leave trivia out.
- No paragraph longer than about three sentences: where there are several separate things, introduce them with a sentence and list them, one line each.
- Don't describe the diff, which the reviewer can read, and don't tell the reviewer where to look or what to skip.
- It must stand on its own: state each decision in its own terms.
Don't add a footer or a note about how this was made; one is added for you. Return the title and the body.`,
  { label: 'write-up', model: 'sonnet', effort: 'medium', schema: obj({ title: str, body: str }) })
if (!w) return fail('write-up')

return result('done', { final_head: lastHead, scan: pre.scan, assumptions: plan.assumptions, follow_ups: plan.follow_ups, final_review: final.summary, pr_title: w.title, pr_body: withFooter(w.body) })
}
try { return await main() } catch (e) { return result('failed', { stage: lastStage, error: String((e && e.message) || e) }) }
