// Loads workflows/review-wf.js in node:vm with stand-in agents, for tests/review-wf.test.mjs and
// tests/pr-snapshot.test.mjs. Its name doesn't match node --test's test-file patterns, so it isn't run on its own.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export const SCRIPT = readFileSync(new URL('../workflows/review-wf.js', import.meta.url), 'utf8')
  .replace(/^export const meta/m, 'const meta')

// What each agent returns, by label, unless a test overrides it. Later tasks add to these.
export const empty = { findings: [], polish: [], refuted: [], covered: [], human_replies: [], note: '' }
export const defaults = {
  scout: () => ({ surfaces: [{ file: 'a.js', tags: ['persistence'] }], lenses: ['correctness', 'quality'] }),
  lens: () => ({ findings: [] }),
  consolidator: () => empty,
  codex: () => ({ exit_code: 0, output: JSON.stringify({ findings: [] }), stderr: '' }),
  verifier: () => ({ threads: [], findings: [] }),
  'late-check': () => ({ exit_code: 0, output: JSON.stringify({ checked_at: '2026-01-01T09:00:00Z', comments: [] }), stderr: '' }),
  late: () => ({ drop: [], replies: [] }),
  tracer: () => ({ findings: [], does_more: false, reason: '', account: 'traced nothing' }),
}
const kind = label => (label.startsWith('lens-') ? 'lens' : label)

export async function run(args, overrides = {}) {
  const calls = []
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, prompt, opts })
    const respond = overrides[opts.label] || overrides[kind(opts.label)] || defaults[opts.label] || defaults[kind(opts.label)] || (() => null)
    return respond(prompt, opts.label, calls)
  }
  const parallel = thunks => Promise.all(thunks.map(t => t().catch(() => null)))
  const budget = { spent: () => 4321 }
  const context = vm.createContext({ args, agent, parallel, phase: () => {}, log: () => {}, budget })
  const result = await vm.runInContext(`(async () => {\n${SCRIPT}\n})()`, context)
  // The result comes from another realm; a JSON round trip makes it plain data for the assertions.
  return { result: JSON.parse(JSON.stringify(result)), calls, prompt: label => (calls.find(c => c.label === label) || {}).prompt }
}
