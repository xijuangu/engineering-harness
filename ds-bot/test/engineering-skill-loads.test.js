import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../src/host/engineering.js'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()

async function project(t) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-skills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'CODING_STANDARDS.md'), 'Use const for fixed values.\n')
  await writeFile(join(repoRaw, 'index.mjs'), 'export const value = 1\n')
  git(repoRaw, 'init', '-q')
  git(repoRaw, 'add', '.')
  git(repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Fixture')
  return { home, repo: await realpath(repoRaw) }
}

const answer = text => [{ event: { data: { message: { content: [{ type: 'text', text }] } } } }]
const skillCall = (callId, name) => ({ type: 'tool/call', data: { callId, name: 'skill', arguments: JSON.stringify({ name }) } })
const skillBody = (callId, name, text = 'Follow the Skill.') => ({
  type: 'tool/result',
  data: { callId, message: { toolCallId: callId, content: `<skill_content name="${name}">\n<skill_instructions>${text}</skill_instructions>\n</skill_content>` } },
})
const failedSkill = (callId, name) => ({
  type: 'tool/result',
  data: { callId, message: { toolCallId: callId, content: `skill "${name}" is unknown or no longer available`, isError: true } },
})

// The DSH Session controller is the only seam replaced here: the real install() runs the
// Main-facing Ticket, the Git worktree and the receipt delivered back to Main.
function host(t, { repo, home, session }) {
  const tools = new Map()
  const listeners = new Map()
  const effects = []
  const delivered = []
  const cwdOf = new Map()
  const titleOf = new Map()
  const modes = new Map()
  const approvals = new Map()
  const taskAgent = id => ({
    session: {
      id, header: { cwd: cwdOf.get(id) },
      append(type, data) {
        if (type === 'sandbox/mode') modes.set(id, data.mode)
        if (type === 'approval/policy') approvals.set(id, data.policy)
      },
    },
    ctx: { tools: { restrict() { return () => {} }, guard() { return () => {} }, register() { return () => {} } } },
  })
  const mainAgent = {
    id: 'chat',
    session: { requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }) },
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      get(name) { return name ? { name } : undefined },
      guard() { return () => {} },
    },
    on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event) },
    effect(installEffect) { const dispose = installEffect(); if (typeof dispose === 'function') effects.push(dispose); return () => {} },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: ({ session }) => ({ mode: modes.get(session.id) ?? 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: session => approvals.get(session.id), config: { policy: 'ask' } }
    },
    sessionController: {
      async create({ sessionId, cwd }) { cwdOf.set(sessionId, cwd); return { sessionId } },
      async prompt({ sessionId }, signal) {
        await session.prompt({
          sessionId, cwd: cwdOf.get(sessionId), title: titleOf.get(sessionId), signal,
          emit: data => listeners.get('session/event')?.({ id: sessionId }, data),
        })
      },
      async wait(request, signal) { return session.wait(request, signal) },
      async cancel() {},
    },
    sessionTitle: { async rename(session, title) { titleOf.set(session.id, title) } },
    workspaceRegistry: { async archiveSession() {} },
    sessions: { async flush() {} },
  }
  install({
    ctx, home, chatOwners: new Map([['chat', 'main']]), isMain: id => id === 'main',
    config: { engineering: { repo, implementerBudgetMs: 10_000, implementerHeartbeatMs: 100 } },
    refresh: async () => {}, load: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true,
    warn: () => {},
    resolveAgent: async id => taskAgent(id),
    selectSessionModel: async () => {},
    deliver: async message => delivered.push(message),
  })
  const call = (action, args = {}) => tools.get('engineering_ticket').execute(
    { action, ...(action === 'overview' ? {} : { id: 'case' }), ...args },
    { agent: mainAgent, signal: new AbortController().signal },
  )
  return {
    call, delivered,
    stop: () => effects.at(-1)?.(),
    state: async () => JSON.parse(await readFile(join(home, 'engineering', 'case', 'state.json'), 'utf8')),
  }
}

async function settle(state, timeout = 30_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const ticket = await state().catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    const attempt = ticket?.attempts?.at(-1)
    if (attempt && attempt.status !== 'running') return { ticket, attempt }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('The Ticket did not settle')
}

const receiptOf = delivered => {
  const text = delivered.at(-1)?.text ?? ''
  return JSON.parse(text.slice(text.lastIndexOf('\n') + 1))
}

test('a Skill body loaded before the Implementer Session failed stays with its Session', async t => {
  const { home, repo } = await project(t)
  const session = {
    async prompt({ cwd, emit }) {
      await mkdir(join(cwd, 'docs'), { recursive: true })
      await writeFile(join(cwd, 'docs', 'partial.md'), '# Partial\n')
      emit(skillCall('s1', 'tdd'))
      emit(skillBody('s1', 'tdd'))
      emit({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    },
    async wait() { return { reason: 'error', output: { records: [] } } },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'failed')
  assert.match(attempt.sessions.implementer, /^session-engineering-/)
  assert.deepEqual(attempt.skills, [
    { role: 'implementer', name: 'tdd', result: 'loaded', session: attempt.sessions.implementer },
  ])
  assert.deepEqual(attempt.checks, { commands: 0, failedCommands: 0 })
  const verification = await readFile(join(home, 'engineering', 'case', 'attempt-1', 'verification.md'), 'utf8')
  assert.match(verification, /^Loaded Skill bodies: tdd$/m)
  const receipt = receiptOf(app.delivered)
  assert.equal(receipt.status, 'failed')
  assert.deepEqual(receipt.skills, attempt.skills)
  assert.equal(receipt.sessions.implementer, attempt.sessions.implementer)
})

test('both review axes keep their Skill body when one axis Session fails', async t => {
  const { home, repo } = await project(t)
  const roleOf = new Map()
  const session = {
    async prompt({ sessionId, cwd, title, emit }) {
      const role = title.endsWith('Implementer') ? 'implementer' : title.endsWith('standards Reviewer') ? 'standards' : 'spec'
      roleOf.set(sessionId, role)
      if (role === 'implementer') {
        await mkdir(join(cwd, 'docs'), { recursive: true })
        await writeFile(join(cwd, 'docs', 'change.md'), '# Change\n')
        emit(skillCall('i1', 'tdd'))
        emit(skillBody('i1', 'tdd'))
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
        return
      }
      emit(skillCall(`${role}-r1`, 'code-review'))
      emit(skillBody(`${role}-r1`, 'code-review'))
      emit({ type: 'turn/end', data: { reason: { kind: role === 'standards' ? 'error' : 'completed' } } })
    },
    async wait({ sessionId }) {
      const role = roleOf.get(sessionId)
      if (role === 'implementer') return { reason: 'idle', output: { records: answer('Done') } }
      if (role === 'standards') return { reason: 'error', output: { records: [] } }
      return { reason: 'idle', output: { records: answer('{"verdict":"pass","findings":[]}') } }
    },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'failed')
  assert.match(attempt.error, /standards Reviewer did not complete/)
  assert.ok(attempt.candidate)
  assert.deepEqual(attempt.reviews.spec, { verdict: 'pass', findings: [] })
  assert.equal(attempt.reviews.standards, undefined)
  assert.deepEqual(attempt.skills, [
    { role: 'implementer', name: 'tdd', result: 'loaded', session: attempt.sessions.implementer },
    { role: 'standards', name: 'code-review', result: 'loaded', session: attempt.sessions.standards },
    { role: 'spec', name: 'code-review', result: 'loaded', session: attempt.sessions.spec },
  ])
  assert.equal(new Set(attempt.skills.map(entry => entry.session)).size, 3)
  const receipt = receiptOf(app.delivered)
  assert.deepEqual(receipt.skills, attempt.skills)
  assert.deepEqual(receipt.sessions, attempt.sessions)
})

test('a cancelled Implementer keeps the Skill body it had loaded', async t => {
  const { home, repo } = await project(t)
  const session = {
    async prompt({ cwd, emit }) {
      await mkdir(join(cwd, 'docs'), { recursive: true })
      await writeFile(join(cwd, 'docs', 'partial.md'), '# Partial\n')
      emit(skillCall('s1', 'tdd'))
      emit(skillBody('s1', 'tdd'))
    },
    wait(_request, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        const timer = setTimeout(() => resolve({ reason: 'timeout', output: { records: [] } }), 20)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const end = Date.now() + 5_000
  while (Date.now() < end) {
    const attempt = (await app.state()).attempts.at(-1)
    if (attempt.skills?.length > 0) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  app.stop()
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'interrupted')
  assert.equal(attempt.endReason, 'cancelled')
  assert.deepEqual(attempt.skills, [
    { role: 'implementer', name: 'tdd', result: 'loaded', session: attempt.sessions.implementer },
  ])
  assert.match(attempt.verification, /^Loaded Skill bodies: tdd$/m)
})

test('role instructions alone leave no load record', async t => {
  const { home, repo } = await project(t)
  const roleOf = new Map()
  const session = {
    async prompt({ sessionId, cwd, title, emit }) {
      const role = title.endsWith('Implementer') ? 'implementer' : 'review'
      roleOf.set(sessionId, role)
      if (role === 'implementer') {
        await mkdir(join(cwd, 'docs'), { recursive: true })
        await writeFile(join(cwd, 'docs', 'change.md'), '# Change\n')
      }
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
    async wait({ sessionId }) {
      return roleOf.get(sessionId) === 'implementer'
        ? { reason: 'idle', output: { records: answer('Done') } }
        : { reason: 'idle', output: { records: answer('{"verdict":"pass","findings":[]}') } }
    },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'delivered', attempt.error)
  assert.deepEqual(Object.keys(attempt.sessions).sort(), ['implementer', 'spec', 'standards'])
  assert.deepEqual(attempt.skills, [])
  const verification = await readFile(join(home, 'engineering', 'case', 'attempt-1', 'verification.md'), 'utf8')
  assert.match(verification, /^No Skill load was recorded in this session\.$/m)
  const receipt = receiptOf(app.delivered)
  assert.deepEqual(receipt.skills, [])
  assert.equal(receipt.sessions.standards, attempt.sessions.standards)
})

test('a failed Skill call is recorded without claiming a loaded body', async t => {
  const { home, repo } = await project(t)
  const roleOf = new Map()
  const session = {
    async prompt({ sessionId, cwd, title, emit }) {
      const role = title.endsWith('Implementer') ? 'implementer' : 'review'
      roleOf.set(sessionId, role)
      if (role === 'implementer') {
        await mkdir(join(cwd, 'docs'), { recursive: true })
        await writeFile(join(cwd, 'docs', 'change.md'), '# Change\n')
        emit(skillCall('s1', 'tdd-not-installed'))
        emit(failedSkill('s1', 'tdd-not-installed'))
        emit(skillCall('s2', 'tdd'))
        emit(skillBody('s2', 'tdd'))
      }
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
    async wait({ sessionId }) {
      return roleOf.get(sessionId) === 'implementer'
        ? { reason: 'idle', output: { records: answer('Done') } }
        : { reason: 'idle', output: { records: answer('{"verdict":"pass","findings":[]}') } }
    },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'delivered', attempt.error)
  assert.deepEqual(attempt.skills.map(({ name, result, role }) => [role, name, result]), [
    ['implementer', 'tdd-not-installed', 'failed'],
    ['implementer', 'tdd', 'loaded'],
  ])
  const verification = await readFile(join(home, 'engineering', 'case', 'attempt-1', 'verification.md'), 'utf8')
  assert.match(verification, /^Loaded Skill bodies: tdd$/m)
  assert.match(verification, /^Skill calls without a loaded body: tdd-not-installed$/m)
  const receipt = receiptOf(app.delivered)
  assert.deepEqual(receipt.skills, attempt.skills)
})

test('the formal Ticket status shows a real Skill body before the Implementer Session ends', async t => {
  const { home, repo } = await project(t)
  let release
  const released = new Promise(resolve => { release = resolve })
  t.after(() => release())
  let returned
  const bodyReturned = new Promise(resolve => { returned = resolve })
  const session = {
    async prompt({ emit }) {
      emit(skillCall('s0', 'grill'))
      emit(skillCall('s1', 'tdd'))
      emit(skillBody('s1', 'tdd'))
      emit(skillCall('s2', 'code-review'))
      emit(failedSkill('s2', 'code-review'))
      returned()
      await released
      emit({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    },
    async wait() { return { reason: 'error', output: { records: [] } } },
  }
  const app = host(t, { repo, home, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  await bodyReturned
  const end = Date.now() + 2_000
  let receipt = {}
  while (Date.now() < end) {
    receipt = JSON.parse(await app.call('status'))
    if (receipt.skills?.some(load => load.name === 'tdd' && load.result === 'loaded')) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  release()
  assert.equal(receipt.status, 'running', 'the Implementer Session is still running')
  assert.deepEqual(receipt.skills, [
    { role: 'implementer', name: 'tdd', result: 'loaded', session: receipt.sessions.implementer },
    { role: 'implementer', name: 'code-review', result: 'failed', session: receipt.sessions.implementer },
  ])
  const { attempt } = await settle(app.state)
  assert.equal(attempt.status, 'failed')
  assert.deepEqual(attempt.skills, receipt.skills, 'the failure path does not record a load twice')
  assert.equal(attempt.skills.filter(load => load.name === 'tdd').length, 1)
  const verification = await readFile(join(home, 'engineering', 'case', 'attempt-1', 'verification.md'), 'utf8')
  assert.match(verification, /^Loaded Skill bodies: tdd$/m)
  assert.match(verification, /^Skill calls without a loaded body: code-review$/m)
})
