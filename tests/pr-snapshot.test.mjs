// Runs scripts/pr-snapshot.sh against a temporary git repository and tests/fixtures/fake-gh, which stands in for gh
// with jq, so the snapshot is checked without the network. Skips itself when bash or jq is missing.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run as runReviewWf } from './review-wf-harness.mjs'
import { MARKER_CASES } from './marker-cases.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/pr-snapshot.sh')
const LATE_SCRIPT = join(ROOT, 'scripts/pr-late-comments.sh')
const FAKE_GH = join(ROOT, 'tests/fixtures/fake-gh')

const has = cmd => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0
const hasJq = has('jq'), hasBash = has('bash')
const skip = !hasBash ? 'bash not installed' : !hasJq ? 'jq not installed' : false
const t = (name, fn) => test(name, { skip }, fn)

// Git runs isolated from the machine's own configuration (signing, hooks, default branch).
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

const at = n => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 3600 * 1000).toISOString()
const SUMMARY_MARK = '<!-- dev-work:review round=1 full=true verdict=needs_work auto_rounds_left=2 -->'
const FINDING_MARK = '<!-- dev-work:review round=1 severity=robustness -->'
const DEVELOP_MARK = '<!-- dev-work:develop revision=1 status=pending_review -->'
const gql = (key, nodes) => ({ data: { repository: { pullRequest: { [key]: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } })
// Splits a list into n pages, in order.
const paged = (items, n) => Array.from({ length: n }, (_, i) => items.slice(Math.ceil(items.length * i / n), Math.ceil(items.length * (i + 1) / n)))

const temps = []
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }) })

// A pull request in a temporary directory: a bare origin, and a repository with base B on main, O (the last reviewed
// commit) and the head H, a child of O; or, with rebased, a head H' on B that doesn't descend from O. main moves on
// to M after B, so the PR's base ref (M) and the merge base (B) differ.
function setup({ reviews, threads, files, comments, prAuthor = 'seb', rebased = false, design, roundAuthor = 'seb', oldSha,
  pending = false, replyBody, headOid, pages = 1, nullAuthors = false, codex, pullComments } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'pr-snapshot-'))
  temps.push(tmp)
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim()
  const origin = join(tmp, 'origin.git'), dir = join(tmp, 'work'), ghDir = join(tmp, 'gh'), bin = join(tmp, 'bin')
  git(tmp, 'init', '-q', '--bare', origin)
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  mkdirSync(dir)
  git(dir, 'init', '-q')
  git(dir, 'remote', 'add', 'origin', origin)
  const commit = (name) => { writeFileSync(join(dir, name + '.js'), name + '\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', name); return git(dir, 'rev-parse', 'HEAD') }
  git(dir, 'checkout', '-q', '-b', 'main')
  const shas = { B: commit('b') }
  shas.M = commit('m')
  git(dir, 'checkout', '-q', '-b', 'reviewed', shas.B)
  shas.O = commit('o')
  shas.H = commit('h')
  if (rebased) { git(dir, 'checkout', '-q', '-b', 'feature', shas.B); shas.H = commit('h2') } else git(dir, 'checkout', '-q', '-b', 'feature')
  git(dir, 'push', '-q', origin, 'main', 'reviewed', 'feature')
  git(dir, 'checkout', '-q', '--detach', shas.H)
  if (design !== undefined) { mkdirSync(join(dir, '.dev-work')); writeFileSync(join(dir, '.dev-work/design.md'), design) }

  const prView = { number: 7, url: 'https://github.com/o/r/pull/7', title: 'T', body: 'DESC-TEXT', author: nullAuthors || prAuthor === null ? null : { login: prAuthor },
    headRefName: 'feature', headRefOid: headOid ?? '@HEAD@', baseRefName: 'main', baseRefOid: '@BASE@', isCrossRepository: false, state: 'OPEN' }
  const defaultReviews = [
    { id: 'R0', author: { login: 'stranger' }, body: 'Looks fine.', state: 'COMMENTED', commit: { oid: '@OLD@' }, submittedAt: at(0.5), createdAt: at(0.5) },
    { id: 'R1', author: nullAuthors ? null : { login: roundAuthor }, body: `**Round 1: full review.**\n\n${SUMMARY_MARK}`, state: 'COMMENTED',
      commit: { oid: oldSha ?? '@OLD@' }, submittedAt: at(1), createdAt: at(1) },
    ...(pending ? [{ id: 'R2', author: { login: 'seb' }, body: '', state: 'PENDING', commit: { oid: '@HEAD@' }, submittedAt: null, createdAt: at(3) }] : []),
  ]
  const comment = (id, author, body, n) => ({ id, author: author === null ? null : { login: author }, body, createdAt: at(n), url: `https://github.com/o/r/pull/7#discussion_${id}` })
  const defaultThreads = [
    { id: 'T1', isResolved: false, resolvedBy: null, path: 'h.js', line: 1, comments: { nodes: [
      comment('C1', 'seb', `🟠 **H**\n\n${FINDING_MARK}`, 1), comment('C2', 'seb', replyBody ?? `Fixed in the next commit.\n\n${DEVELOP_MARK}`, 2)] } },
    { id: 'T2', isResolved: false, resolvedBy: null, path: 'h.js', line: 1, comments: { nodes: [comment('C3', nullAuthors ? null : 'seb', 'BODY-TEXT why?', 2)] } },
  ]
  const defaultFiles = [{ sha: 'x', filename: 'h.js', status: 'added', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+h' },
    { sha: 'y', filename: 'o.js', status: 'added', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+o' }]
  const defaultComments = [{ id: 1, user: { login: 'seb' }, body: 'CONVO-TEXT', created_at: at(1) }, { id: 2, user: { login: 'stranger' }, body: 'CONVO-2', created_at: at(2) }]

  mkdirSync(ghDir)
  const fill = s => s.replaceAll('@HEAD@', shas.H).replaceAll('@BASE@', shas.M).replaceAll('@OLD@', shas.O)
  const write = (name, value) => writeFileSync(join(ghDir, name), fill(JSON.stringify(value)))
  write('pr-view.json', prView)
  write('reviews.json', (reviews ?? paged(defaultReviews, pages)).map(p => gql('reviews', p)))
  write('threads.json', (threads ?? paged(defaultThreads, pages)).map(p => gql('reviewThreads', p)))
  write('files.json', files ?? paged(defaultFiles, pages))
  write('comments.json', comments ?? paged(defaultComments, pages))
  write('pull-comments.json', pullComments ?? [[]])

  mkdirSync(bin)
  symlinkSync(FAKE_GH, join(bin, 'gh'))
  if (codex) {
    const body = codex === 'signed-in' ? 'echo "Logged in using ChatGPT"; exit 0' : 'echo "Not logged in"; exit 1'
    writeFileSync(join(bin, 'codex'), `#!/usr/bin/env bash\n[ "$1 $2" = "login status" ] || exit 2\n${body}\n`); chmodSync(join(bin, 'codex'), 0o755)
  }
  const sh = (args, env = {}) => spawnSync('bash', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DIR: ghDir, ...env } })
  const late = (args, env = {}) => spawnSync('bash', [LATE_SCRIPT, ...args], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DIR: ghDir, ...env } })
  return { dir, sh, late, shas, ghDir, bin }
}
const snapshot = dir => JSON.parse(readFileSync(join(dir, '.dev-work/pr.json'), 'utf8'))
const argsOf = out => { assert.equal(out.status, 0, out.stderr); return JSON.parse(out.stdout) }

t('the script writes pr.json and prints args with metadata only', () => {
  const { dir, sh, ghDir } = setup({})
  const out = sh(['7', 'o/r', 'seb', 'seb'])
  assert.equal(out.status, 0, out.stderr)
  const args = JSON.parse(out.stdout)
  assert.deepEqual(Object.keys(args), ['pr', 'since', 'rounds', 'threads', 'paths', 'logins', 'reviewer', 'codex', 'robustness', 'late'])
  for (const t of ['BODY-TEXT', 'CONVO-TEXT', 'DESC-TEXT', 'Round 1: full review']) assert.ok(!out.stdout.includes(t), t)
  assert.deepEqual(args.paths, { pr: '.dev-work/pr.json', design: '' })
  assert.deepEqual(args.rounds.length, 1)   // the stranger's unmarked review is in pr.json only
  assert.equal(args.rounds[0].mark, SUMMARY_MARK)
  assert.equal(args.threads[0].comments[0].mark, FINDING_MARK); assert.equal(args.threads[1].comments[0].mark, null)
  assert.equal(args.threads[0].url, 'https://github.com/o/r/pull/7#discussion_C1')
  assert.deepEqual([args.logins, args.reviewer], [['seb'], 'seb'])
  const snap = snapshot(dir)
  assert.deepEqual(Object.keys(snap), ['pr', 'files', 'reviews', 'threads', 'conversation'])
  assert.equal(snap.pr.body, 'DESC-TEXT'); assert.equal(snap.conversation[0].body, 'CONVO-TEXT')
  assert.equal(snap.reviews.length, 2); assert.ok(snap.files.every(f => !('patch' in f)))
  // Nothing else is written in the worktree, and no temporary file is left behind.
  assert.deepEqual(readdirSync(join(dir, '.dev-work')), ['pr.json'])
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }), '?? .dev-work/\n')
  // Each call is made once.
  assert.equal(readFileSync(join(ghDir, 'calls.log'), 'utf8').trim().split('\n').length, 5)
})

t('since is the last reviewed commit when it is in the head\'s history, and base is the merge base', () => {
  const { sh, shas } = setup({})
  const args = argsOf(sh(['7', 'o/r', 'seb', 'seb']))
  assert.equal(args.since, shas.O); assert.equal(args.pr.base, shas.B); assert.equal(args.pr.head, shas.H)
  assert.deepEqual(args.pr.files, ['h.js', 'o.js']); assert.equal(args.pr.author, 'seb')
})

t('since is null after a rebase, with no earlier round, or when the commit cannot be fetched', () => {
  assert.equal(argsOf(setup({ rebased: true }).sh(['7', 'o/r', 'seb', 'seb'])).since, null)
  assert.equal(argsOf(setup({ reviews: [[]] }).sh(['7', 'o/r', 'seb', 'seb'])).since, null)
  assert.equal(argsOf(setup({ oldSha: '0123456789abcdef0123456789abcdef01234567' }).sh(['7', 'o/r', 'seb', 'seb'])).since, null)
})

t('a round by someone else does not set since', () => {
  const s = setup({ roundAuthor: 'stranger' })
  assert.equal(argsOf(s.sh(['7', 'o/r', 'seb', 'seb'])).since, null)
})

// GraphQL gives a bot's login without [bot], REST gives it with, and gh pr view gives a bot author as app/<login>.
t('bot accounts appear in args under the login GraphQL gives them', () => {
  const s = setup({ roundAuthor: 'dw-review', prAuthor: 'app/dependabot' })
  const args = argsOf(s.sh(['7', 'o/r', 'dw-review[bot]', 'seb', 'helper[bot]']))
  assert.deepEqual([args.reviewer, args.logins], ['dw-review', ['seb', 'helper']])
  assert.equal(args.since, s.shas.O)
  assert.equal(args.pr.author, 'dependabot')
})

t('paths.design names the design when the skill copied one', () => {
  assert.equal(argsOf(setup({ design: 'D' }).sh(['7', 'o/r', 'seb', 'seb'])).paths.design, '.dev-work/design.md')
})

t('the snapshot reads the robustness line and defaults to production', () => {
  assert.equal(argsOf(setup({}).sh(['7', 'o/r', 'seb', 'seb'])).robustness, 'production')
  assert.equal(argsOf(setup({ design: '# D\n\nRobustness: personal\n' }).sh(['7', 'o/r', 'seb', 'seb'])).robustness, 'personal')
  assert.equal(argsOf(setup({ design: 'Uses `Robustness: prototype | personal | production`.\n' }).sh(['7', 'o/r', 'seb', 'seb'])).robustness, 'production')
})

t('a gh failure exits non-zero with the error and prints nothing', () => {
  const { dir, sh } = setup({})
  const out = sh(['7', 'o/r', 'seb', 'seb'], { FAKE_GH_FAIL: '1' })
  assert.notEqual(out.status, 0); assert.equal(out.stdout, ''); assert.match(out.stderr, /HTTP 502/)
  assert.ok(!existsSync(join(dir, '.dev-work/pr.json')))
})

t('a pending review stops the snapshot', () => {
  const out = setup({ pending: true }).sh(['7', 'o/r', 'seb', 'seb'])
  assert.notEqual(out.status, 0); assert.equal(out.stdout, ''); assert.match(out.stderr, /A pending review is waiting on this pull request/)
})

t('codex is reported as signed in or signed out', () => {
  assert.deepEqual(argsOf(setup({ codex: 'signed-in' }).sh(['7', 'o/r', 'seb', 'seb'])).codex, { available: true, reason: '' })
  assert.deepEqual(argsOf(setup({ codex: 'signed-out' }).sh(['7', 'o/r', 'seb', 'seb'])).codex, { available: false, reason: 'Not logged in' })
})

const realCodex = spawnSync('bash', ['-c', 'command -v codex'], { stdio: 'ignore' }).status === 0
test('codex is reported as not installed', { skip: skip || (realCodex && 'a real codex is on PATH') }, () => {
  assert.deepEqual(argsOf(setup({}).sh(['7', 'o/r', 'seb', 'seb'])).codex, { available: false, reason: 'not installed' })
})

t('awkward bodies survive into pr.json and the mark is still found', () => {
  const body = 'say "hi" \\ back\tslash\n🔴 x --> y\n\n<!-- dev-work:develop round=1 status=pending_review -->'
  const s = setup({ replyBody: body })
  const out = s.sh(['7', 'o/r', 'seb', 'seb'])
  assert.equal(argsOf(out).threads[0].comments[1].mark, '<!-- dev-work:develop round=1 status=pending_review -->')
  assert.equal(snapshot(s.dir).threads[0].comments.nodes[1].body, body)
})

t('every page of every paginated call is kept', () => {
  const s = setup({ pages: 2 })
  const args = argsOf(s.sh(['7', 'o/r', 'seb', 'seb']))
  const snap = snapshot(s.dir)
  assert.deepEqual(args.pr.files, ['h.js', 'o.js']); assert.deepEqual(snap.files.map(f => f.filename), ['h.js', 'o.js'])
  assert.deepEqual(args.rounds.map(r => r.mark), [SUMMARY_MARK]); assert.deepEqual(snap.reviews.map(r => r.id), ['R0', 'R1'])
  assert.deepEqual(args.threads.map(t => t.id), ['T1', 'T2']); assert.deepEqual(snap.threads.map(t => t.id), ['T1', 'T2'])
  assert.deepEqual(snap.conversation.map(c => c.body), ['CONVO-TEXT', 'CONVO-2'])
  const log = readFileSync(join(s.ghDir, 'calls.log'), 'utf8')
  assert.equal(log.match(/--paginate/g).length, 4)
})

t('a deleted author is null in args', () => {
  const args = argsOf(setup({ nullAuthors: true }).sh(['7', 'o/r', 'seb', 'seb']))
  assert.equal(args.pr.author, null); assert.equal(args.rounds[0].author, null); assert.equal(args.threads[1].comments[0].author, null)
})

t('bad arguments or a moved head exit non-zero with nothing on stdout', () => {
  const s = setup({})
  for (const a of [['7', 'o/r', 'seb'], ['x', 'o/r', 'seb', 'seb'], ['7', 'o r', 'seb', 'seb'], ['7', 'o/r', 'seb', 'se;b']]) {
    const out = s.sh(a); assert.notEqual(out.status, 0, a.join(' ')); assert.equal(out.stdout, ''); assert.notEqual(out.stderr, '')
  }
  const moved = setup({ headOid: '0123456789abcdef0123456789abcdef01234567' }).sh(['7', 'o/r', 'seb', 'seb'])
  assert.notEqual(moved.status, 0); assert.equal(moved.stdout, ''); assert.match(moved.stderr, /moved/)
})

t('the script\'s args pass review-wf\'s input check', async () => {
  const args = argsOf(setup({}).sh(['7', 'o/r', 'seb', 'seb']))
  // since is set, so this is a later round: no scout runs, the tracer does.
  const { result } = await runReviewWf(args, { tracer: () => null })
  assert.equal(result.stage, 'tracer')
})

t('pr.json has one item per line, so a thread is found by its id', () => {
  const { dir, sh } = setup({})
  const out = sh(['7', 'o/r', 'seb', 'seb'])
  assert.equal(out.status, 0, out.stderr)
  const snap = snapshot(dir)
  const lines = readFileSync(join(dir, '.dev-work/pr.json'), 'utf8').trimEnd().split('\n')
  const items = snap.files.length + snap.reviews.length + snap.threads.length + snap.conversation.length
  // the pr line, a header and a closer for each of four groups, and one line per item
  assert.equal(lines.length, 1 + 4 * 2 + items + 0)
  for (const t of snap.threads) {
    const hit = lines.filter(l => l.includes(t.id))
    assert.equal(hit.length, 1)
    assert.equal(JSON.parse(hit[0].replace(/,$/, '')).id, t.id)
  }
  assert.ok(lines.every(l => l.length < 4000))
})

t('a login with an underscore (an Enterprise Managed User) is accepted', () => {
  const { sh } = setup({})
  const out = sh(['7', 'o/r', 'seb_acme', 'seb_acme'])
  assert.equal(out.status, 0, out.stderr)
})

t('a pull request that tracks .dev-work, or links it, is refused', () => {
  const { dir, sh } = setup({})
  const git = (...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' })
  mkdirSync(join(dir, '.dev-work')); writeFileSync(join(dir, '.dev-work/design.md'), 'EVIL')
  git('add', '-f', '.dev-work/design.md'); git('commit', '-q', '-m', 'x')
  const head = git('rev-parse', 'HEAD').trim()
  const out = sh(['7', 'o/r', 'seb', 'seb'], {})
  assert.notEqual(out.status, 0)
  assert.ok(out.stderr.includes('.dev-work') , out.stderr)
  assert.ok(head)
})
t('a pull request that tracks .DEV-WORK in another case is refused', () => {
  const { dir, sh } = setup({})
  const git = (...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' })
  mkdirSync(join(dir, '.DEV-WORK')); writeFileSync(join(dir, '.DEV-WORK/design.md'), 'EVIL')
  git('add', '-f', '.DEV-WORK/design.md'); git('commit', '-q', '-m', 'x')
  const out = sh(['7', 'o/r', 'seb', 'seb'], {})
  assert.notEqual(out.status, 0)
  assert.match(out.stderr, /tracks \.dev-work/)
})
t('a .dev-work symlink is refused and nothing is written through it', () => {
  const { dir, sh } = setup({})
  const target = mkdtempSync(join(tmpdir(), 'elsewhere-')); temps.push(target)
  symlinkSync(target, join(dir, '.dev-work'))
  const out = sh(['7', 'o/r', 'seb', 'seb'])
  assert.notEqual(out.status, 0); assert.match(out.stderr, /symlink/)
  assert.deepEqual(readdirSync(target), [])
})

t('the late-comments script prints only comments created after the time, and saves their bodies', () => {
  const s = setup({ pullComments: [[{ id: 11, in_reply_to_id: null, user: { login: 'seb' }, body: 'LATE-BODY', created_at: at(5), html_url: 'u11' }, { id: 10, user: { login: 'seb' }, body: 'OLD', created_at: at(1), html_url: 'u10' }]] })
  const out = s.late(['7', 'o/r', at(2)]); assert.equal(out.status, 0, out.stderr)
  const r = JSON.parse(out.stdout)
  assert.deepEqual(r.comments.map(c => [c.kind, c.id, c.in_reply_to, c.author]), [['review', 11, null, 'seb']])
  assert.ok(!out.stdout.includes('LATE-BODY')); assert.match(readFileSync(join(s.dir, '.dev-work/late.json'), 'utf8'), /LATE-BODY/)
})
t('the late-comments script reads issue comments too, drops [bot] from logins and reads markers', () => {
  const mark = '<!-- dev-work:review round=1 full=true verdict=needs_work auto_rounds_left=2 -->'
  const s = setup({ comments: [[{ id: 5, user: { login: 'helper[bot]' }, body: `x\n${mark}`, created_at: at(4), html_url: 'u5' }, { id: 4, user: { login: 'seb' }, body: 'old', created_at: at(1), html_url: 'u4' }]] })
  const r = JSON.parse(s.late(['7', 'o/r', at(2)]).stdout)
  assert.deepEqual(r.comments, [{ kind: 'issue', id: 5, in_reply_to: null, author: 'helper', created_at: at(4), url: 'u5', mark }])
  assert.match(r.checked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.ok(readFileSync(join(s.dir, '.dev-work/late.json'), 'utf8').includes('"conversation"'))
  // With nothing late, the list is empty.
  assert.deepEqual(JSON.parse(setup({}).late(['7', 'o/r', at(9)]).stdout).comments, [])
})
t('the late-comments script prints nothing and fails when gh fails or an argument is wrong', () => {
  const s = setup({})
  const bad = s.late(['7', 'o/r', at(2)], { FAKE_GH_FAIL: '1' })
  assert.notEqual(bad.status, 0); assert.equal(bad.stdout, ''); assert.match(bad.stderr, /HTTP 502/)
  assert.ok(!existsSync(join(s.dir, '.dev-work/late.json')))
  for (const a of [['7', 'o/r'], ['x', 'o/r', at(1)], ['7', 'o', at(1)], ['7', 'o/r', 'yesterday']]) {
    const o = s.late(a); assert.notEqual(o.status, 0, a.join(' ')); assert.equal(o.stdout, '')
  }
})
t('the snapshot prints the late check with the time it started reading', () => {
  const args = argsOf(setup({}).sh(['7', 'o/r', 'seb', 'seb']))
  assert.match(args.late.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/); assert.match(args.late.command, /\/scripts\/pr-late-comments\.sh 7 o\/r \S+Z$/)
})

// Every table body, as review comments in one thread for the snapshot and as issue comments for the late script.
const extractBoth = () => {
  const nodes = MARKER_CASES.map((c, i) => ({ id: `C${i}`, author: { login: 'seb' }, body: c.body, createdAt: at(2), url: `https://github.com/o/r/pull/7#discussion_C${i}` }))
  const s = setup({ threads: [[{ id: 'T1', isResolved: false, resolvedBy: null, path: 'h.js', line: 1, comments: { nodes } }]],
    comments: [MARKER_CASES.map((c, i) => ({ id: 100 + i, user: { login: 'seb' }, body: c.body, created_at: at(4), html_url: `u${i}` }))] })
  return { snap: argsOf(s.sh(['7', 'o/r', 'seb', 'seb'])).threads[0].comments.map(c => c.mark),
    late: JSON.parse(s.late(['7', 'o/r', at(3)]).stdout).comments.map(c => c.mark) }
}
t('both scripts extract each body\'s marker as the shared table says', () => {
  const { snap, late } = extractBoth()
  assert.deepEqual(snap, MARKER_CASES.map(c => c.mark)); assert.deepEqual(late, MARKER_CASES.map(c => c.mark))
})
t('the two scripts extract the same marker from every body', () => { const { snap, late } = extractBoth(); assert.deepEqual(snap, late) })
t('both scripts load the one marker definition and keep no pattern of their own', () => {
  for (const f of [SCRIPT, LATE_SCRIPT]) { const src = readFileSync(f, 'utf8'); assert.match(src, /dev-work-mark\.jq/); assert.doesNotMatch(src, /dev-work:\(\?:/) }
})
t('a review written over several lines with tabs is still a round', () => {
  const mark = '<!--\n\tdev-work:review  round=1\tfull=true verdict=needs_work\n auto_rounds_left=2 -->'
  const args = argsOf(setup({ reviews: [[{ id: 'R1', author: { login: 'seb' }, body: `x\n${mark}`, state: 'COMMENTED', commit: { oid: '@OLD@' }, submittedAt: at(1), createdAt: at(1) }]] }).sh(['7', 'o/r', 'seb', 'seb']))
  assert.equal(args.rounds.length, 1); assert.equal(args.rounds[0].mark, mark)
})
t('the reviewer classifies a multi-line develop reply from the snapshot as the one-line form', async () => {
  const multi = '<!--\n dev-work:develop\trevision=1\r\n status=pending_review   answer=change\n-->'
  const a = argsOf(setup({ replyBody: `Fixed.\n\n${multi}` }).sh(['7', 'o/r', 'seb', 'seb']))
  const b = argsOf(setup({}).sh(['7', 'o/r', 'seb', 'seb']))
  const [ra, rb] = [await runReviewWf(a), await runReviewWf(b)]
  assert.deepEqual(ra.result.open, rb.result.open); assert.equal(ra.result.verdict, rb.result.verdict)
})
