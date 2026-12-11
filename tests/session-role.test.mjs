// Runs scripts/session-role.sh against a temporary state directory, so the role a session has run is checked without
// touching the machine's Claude configuration. Skips itself when bash is missing.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/session-role.sh')
const skip = spawnSync('bash', ['-c', 'exit 0']).status === 0 ? false : 'bash not installed'
const t = (name, fn) => test(name, { skip }, fn)

const tmp = mkdtempSync(join(tmpdir(), 'session-role-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

const role = (r, id) => spawnSync('bash', [SCRIPT, r, id], { env: { ...process.env, CLAUDE_CONFIG_DIR: tmp }, encoding: 'utf8' })

t('the first role is recorded and the same role runs again', () => {
  assert.equal(role('develop', 's1').status, 0)
  assert.equal(role('develop', 's1').status, 0)
})

t('the other role in the same session is refused with a message', () => {
  role('develop', 's2')
  const r = role('review', 's2')
  assert.equal(r.status, 3)
  assert.match(r.stderr, /already ran \/dev-work:develop\. Run \/dev-work:review in a separate session\./)
})

t('another session is independent', () => {
  role('review', 's3')
  assert.equal(role('develop', 's4').status, 0)
})

t('a missing or unsubstituted session id is refused', () => {
  for (const id of ['', '${CLAUDE_SESSION_ID}', '../x']) assert.equal(role('review', id).status, 2)
})
