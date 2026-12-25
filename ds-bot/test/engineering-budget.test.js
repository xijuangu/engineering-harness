import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../src/host/engineering.js'
import { sessionRunner } from '../src/host/engineering-sessions.js'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()

async function project(t) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-budget-'))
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
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })

// A DSH timeout consumes the requested slice. Immediate timeouts instead stress
// the state file with a tight loop of concurrent reads and replacements.
async function waitForTimeout({ timeoutMs }) {
  await new Promise(resolve => setTimeout(resolve, timeoutMs))
  return { reason: 'timeout', output: { records: [] } }
}

// The DSH Session controller is the only seam replaced here. Everything above it is the
// real install(): the Main-facing tool call, the Ticket state, the Git worktree, and the
// receipt delivered back to Main.
function host(t, { repo, home, budgetMs, heartbeatMs, session }) {
  const tools = new Map()
  const listeners = new Map()
  const effects = []
  const archived = []
  const cancelled = []
  const delivered = []
  const warnings = []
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
      async cancel({ sessionId }) { cancelled.push(sessionId) },
    },
    sessionTitle: { async rename(session, title) { titleOf.set(session.id, title) } },
    workspaceRegistry: { async archiveSession(id, options) { archived.push({ id, options }) } },
    sessions: { async flush() {} },
  }
  install({
    ctx, home, chatOwners: new Map([['chat', 'main']]), isMain: id => id === 'main',
    config: { engineering: { repo, implementerBudgetMs: budgetMs, implementerHeartbeatMs: heartbeatMs } },
    refresh: async () => {}, load: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true,
    warn: (...args) => warnings.push(args),
    resolveAgent: async id => taskAgent(id),
    selectSessionModel: async () => {},
    deliver: async message => delivered.push(message),
  })
  const call = (action, args = {}) => tools.get('engineering_ticket').execute(
    { action, ...(action === 'overview' ? {} : { id: 'case' }), ...args },
    { agent: mainAgent, signal: new AbortController().signal },
  )
  return {
    call, delivered, archived, cancelled, warnings,
    stop: () => effects.at(-1)?.(),
    state: async () => JSON.parse(await readFile(join(home, 'engineering', 'case', 'state.json'), 'utf8')),
  }
}

async function settle(state, timeout = 5000) {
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

test('a reviewer keeps running across wait slices without a configured deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const listeners = new Map()
  const waits = []
  let emit
  const ctx = {
    on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event) },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return name ? { name } : undefined }, guard() { return () => {} } },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        emit = data => listeners.get('session/event')?.({ id: sessionId }, data)
        emit({ type: 'tool/call', data: { callId: 'c1', name: 'skill', arguments: { name: 'code-review' } } })
        emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: '<skill_content name="code-review">Review the candidate.</skill_content>' } } })
      },
      async wait({ timeoutMs }) {
        waits.push(timeoutMs)
        t.mock.timers.tick(timeoutMs)
        if (waits.length < 70) return { reason: 'timeout', output: { records: [] } }
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
        return { reason: 'idle', output: { records: answer('Done') } }
      },
    },
    sessions: { async flush() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() {} },
  }
  const agent = {
    session: { id: 'sess', header: { cwd: '/ticket' }, append() {} },
    ctx: { tools: { restrict() { return () => {} }, guard() { return () => {} }, register() { return () => {} } } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
  const result = await run({ title: 'Spec review', cwd: '/ticket', route: {}, role: 'review', prompt: 'Go',
    record: async () => {}, signal: new AbortController().signal })
  assert.deepEqual(waits, Array(70).fill(30_000))
  assert.equal(result.durationMs, 2_100_000)
  assert.equal(result.budgetMs, undefined)
  assert.equal(result.endReason, 'completed')
  assert.equal(result.text, 'Done')
  assert.equal(result.skills[0]?.result, 'loaded')
})

test('stopping an engineering Session cancels only that task and keeps its recorded evidence', async t => {
  const waits = new Map()
  const cancelled = []
  const waiting = Promise.withResolvers()
  const listeners = new Set()
  const emit = (id, event) => { for (const listener of listeners) listener({ id }, event) }
  const rt = {
    taskOwners: new Map(),
    save: async () => {},
    createSession: async title => title,
    selectSessionModel: async () => {},
    desiredModel: async () => 'provider/model',
    warn: assert.fail,
    resolveAgent: async id => ({
      session: { id, header: { cwd: '/ticket' }, append() {} },
      ctx: { tools: { restrict: () => () => {}, guard: () => () => {} } },
    }),
    ctx: {
      on(event, handler) {
        if (event !== 'session/event') return () => {}
        listeners.add(handler)
        return () => listeners.delete(handler)
      },
      get(name) {
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
        if (name === 'approval') return { overrideOf: () => 'never' }
      },
      tools: { get: name => ({ name }), guard: () => () => {} },
      sessionTitle: { rename: async () => {} },
      sessionController: {
        async cancel({ sessionId }) { cancelled.push(sessionId) },
        async prompt({ sessionId }) {
          emit(sessionId, { type: 'tool/call', data: { callId: 'test', name: 'bash', arguments: { command: 'npm test' } } })
          emit(sessionId, { type: 'tool/result', data: { message: { toolCallId: 'test', content: 'ok\n[exit code: 0]' } } })
        },
        wait({ sessionId }, signal) {
          return new Promise((resolve, reject) => {
            waits.set(sessionId, resolve)
            signal.addEventListener('abort', () => reject(aborted()), { once: true })
            if (waits.size === 2) waiting.resolve()
          })
        },
      },
      workspaceRegistry: { archiveSession: async () => {} },
    },
  }
  const parent = new AbortController()
  const run = sessionRunner(rt)
  const runBot = bot => run({ title: bot.id, bot, cwd: '/ticket', role: 'implement', prompt: 'Go', record: async () => {}, signal: parent.signal })
  const stopped = { id: 'first' }
  const other = { id: 'second' }
  const first = runBot(stopped)
  const second = runBot(other)
  t.after(async () => { parent.abort(); await Promise.allSettled([first, second]) })
  await waiting.promise
  await run.openTask('first')
  assert.equal(run.cancelTask('first'), true)
  assert.equal(run.cancelTask('first'), false)
  assert.equal(run.cancelTask('unknown'), false)
  await assert.rejects(first, error => {
    assert.equal(error.endReason, 'cancelled')
    assert.match(error.evidence.verification, /\$ npm test \[status: ok\]/)
    return true
  })
  assert.equal(stopped.tasks[0].status, 'cancelled')
  assert.equal(other.tasks[0].status, 'running')
  assert.deepEqual(cancelled, ['first'])
  emit('second', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  waits.get('second')({ reason: 'idle', output: { records: answer('Done') } })
  assert.equal((await second).endReason, 'completed')
  assert.equal(run.cancelTask('second'), false)
})

test('a healthy Ticket keeps working across wait slices inside its budget and delivers', async t => {
  const { home, repo } = await project(t)
  const roleOf = new Map()
  let implementerWaits = 0
  let worktree
  const session = {
    async prompt({ sessionId, title, cwd, emit }) {
      const implementer = title.endsWith('Implementer')
      roleOf.set(sessionId, implementer ? 'implement' : 'review')
      if (implementer) {
        worktree = cwd
        await mkdir(join(cwd, 'docs'), { recursive: true })
        await writeFile(join(cwd, 'docs', 'change.md'), '# Change\n')
        emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
        emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: 'ok\n[exit code: 0]' } } })
      }
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
    async wait({ sessionId }) {
      if (roleOf.get(sessionId) === 'review') return { reason: 'idle', output: { records: answer('{"verdict":"pass","findings":[]}') } }
      implementerWaits += 1
      return implementerWaits <= 3
        ? { reason: 'timeout', output: { records: [] } }
        : { reason: 'idle', output: { records: answer('Done') } }
    },
  }
  const app = host(t, { repo, home, budgetMs: 2_000, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { ticket, attempt } = await settle(app.state, 30_000)
  assert.equal(implementerWaits, 4)
  assert.equal(attempt.status, 'delivered')
  assert.equal(attempt.endReason, 'completed')
  assert.equal(attempt.progress.phase, 'completed')
  assert.equal(attempt.checks.commands, 1)
  assert.match(attempt.verification, /\$ npm test \[status: ok\]/)
  assert.deepEqual(Object.fromEntries(Object.entries(attempt.reviews).map(([axis, report]) => [axis, report.verdict])),
    { standards: 'pass', spec: 'pass' })
  assert.equal(git(repo, 'show', `${attempt.candidate}:docs/change.md`), '# Change')
  assert.equal(attempt.worktree, worktree)
  const receipt = app.delivered.at(-1)?.text ?? ''
  assert.match(receipt, /"status":"delivered"/)
  assert.match(receipt, /"verification":/)
  assert.equal(ticket.attempts.length, 1)
})

test('successful checks still reach review after the Implementer stops the GUI smoke process', async t => {
  const { home, repo } = await project(t)
  const replies = new Map()
  const session = {
    async prompt({ sessionId, title, cwd, emit }) {
      const isImplementation = title.endsWith('Implementer')
      replies.set(sessionId, isImplementation ? 'Done' : '{"verdict":"pass","findings":[]}')
      if (isImplementation) {
        await writeFile(join(cwd, 'index.mjs'), 'export const value = 2\n')
        const call = (callId, name, args) => emit({ type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } })
        const result = (callId, content) => emit({ type: 'tool/result', data: { callId, message: { toolCallId: callId, content } } })
        call('check', 'bash', { command: 'python3 -m unittest' })
        result('check', 'Tests passed\n[exit code: 0]')
        call('gui', 'bash', { command: 'python3 -m timer', run_in_background: true })
        result('gui', 'started background job job-1')
        call('ready', 'job_output', { job_id: 'job-1' })
        result('ready', 'Window is visible\n[status: running]')
        call('stop', 'job_kill', { job_id: 'job-1' })
        result('stop', 'requested cancellation of job job-1')
        call('stopped', 'job_output', { job_id: 'job-1' })
        result('stopped', '[status: killed, signal: SIGTERM]')
      }
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
    async wait({ sessionId }) { return { reason: 'idle', output: { records: answer(replies.get(sessionId)) } } },
  }
  const app = host(t, { repo, home, budgetMs: 5_000, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'delivered', attempt.error)
  assert.match(attempt.candidate, /^[0-9a-f]{40}$/)
  assert.deepEqual(attempt.checks, { commands: 2, failedCommands: 0, stoppedCommands: 1 })
  assert.equal(attempt.reviews.standards.verdict, 'pass')
  assert.equal(attempt.reviews.spec.verdict, 'pass')
  assert.match(attempt.verification, /\$ python3 -m timer \[status: stopped \(background job job-1\)\]/)
})

test('a completed Implementer with an uncollected background check is not delivered', async t => {
  const { home, repo } = await project(t)
  let worktree
  const session = {
    async prompt({ cwd, emit }) {
      worktree = cwd
      await writeFile(join(cwd, 'notes.md'), '# Uncommitted\n')
      emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm run verify', run_in_background: true }) } })
      emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: 'started background job job-1' } } })
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
    async wait() { return { reason: 'idle', output: { records: answer('Done') } } },
  }
  const app = host(t, { repo, home, budgetMs: 5_000, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'failed')
  assert.equal(attempt.endReason, 'failed')
  assert.equal(attempt.candidate, undefined)
  assert.deepEqual(attempt.reviews, {})
  assert.deepEqual(attempt.checks, { commands: 1, failedCommands: 0, unknownCommands: 1 })
  assert.deepEqual(attempt.skills, [])
  assert.match(attempt.verification, /\$ npm run verify \[status: unknown \(background job job-1\)\]/)
  assert.match(attempt.error, /partial evidence/)
  assert.equal(attempt.worktree, worktree)
  assert.equal(await readFile(join(worktree, 'notes.md'), 'utf8'), '# Uncommitted\n')
})

test('a running Ticket reports heartbeat progress with its budget until it settles', async t => {
  const { home, repo } = await project(t)
  const session = {
    async prompt({ emit }) {
      emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
      emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: 'ok\n[exit code: 0]' } } })
    },
    wait: waitForTimeout,
  }
  const app = host(t, { repo, home, budgetMs: 3_000, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const end = Date.now() + 5_000
  let progress
  while (Date.now() < end) {
    progress = (await app.state()).attempts.at(-1).progress
    if (progress?.phase === 'running') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(progress.phase, 'running')
  assert.equal(progress.budgetMs, 3_000)
  assert.equal(progress.commands, 1)
  assert.ok(progress.lastEventAt >= progress.startedAt)
  const status = JSON.parse(await app.call('status'))
  assert.equal(status.status, 'running')
  assert.equal(status.progress.phase, 'running')
  assert.equal(status.verification, undefined)
  await app.stop()
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'interrupted')
  assert.equal(attempt.endReason, 'cancelled')
})

test('a Ticket that reaches its budget keeps partial verification evidence, reason, and a resumable worktree', async t => {
  const { home, repo } = await project(t)
  let worktree
  const session = {
    async prompt({ cwd, emit }) {
      worktree = cwd
      await mkdir(join(cwd, 'docs'), { recursive: true })
      await writeFile(join(cwd, 'docs', 'partial.md'), '# Partial work\n')
      emit({ type: 'tool/call', data: { callId: 's1', name: 'skill', arguments: '{"name":"tdd"}' } })
      emit({ type: 'tool/result', data: { callId: 's1', message: { toolCallId: 's1',
        content: '<skill_content name="tdd">\n<skill_instructions>Red, green, refactor.</skill_instructions>\n</skill_content>' } } })
      emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
      emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: '2 passed\n[exit code: 0]' } } })
      emit({ type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'npm run slow-check', run_in_background: true }) } })
      emit({ type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: 'started background job job-1' } } })
      emit({ type: 'tool/call', data: { callId: 'c3', name: 'job_output', arguments: JSON.stringify({ job_id: 'job-1', wait: true }) } })
      emit({ type: 'tool/result', data: { callId: 'c3', message: { toolCallId: 'c3', content: 'verified\n[status: completed, exit code: 0]' } } })
      emit({ type: 'tool/call', data: { callId: 'c4', name: 'bash', arguments: JSON.stringify({ command: 'sleep 30 && npm run e2e' }) } })
    },
    wait: waitForTimeout,
  }
  const app = host(t, { repo, home, budgetMs: 400, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'failed')
  assert.equal(attempt.endReason, 'timeout', attempt.error)
  assert.deepEqual(attempt.checks, { commands: 3, failedCommands: 0, unknownCommands: 1 })
  assert.deepEqual(attempt.skills, [
    { role: 'implementer', name: 'tdd', result: 'loaded', session: attempt.sessions.implementer },
  ])
  assert.match(attempt.verification, /\$ npm test \[status: ok\]/)
  assert.match(attempt.verification, /\$ npm run slow-check \[status: ok \(background job job-1\)\]/)
  assert.match(attempt.verification, /\$ sleep 30 && npm run e2e \[status: unknown\]/)
  assert.match(attempt.error, /400ms run budget/)
  assert.equal(attempt.candidate, undefined)
  assert.deepEqual(attempt.reviews, {})
  assert.equal(attempt.worktree, worktree)
  assert.equal(await readFile(join(worktree, 'docs/partial.md'), 'utf8'), '# Partial work\n')
  assert.equal(git(repo, 'rev-parse', `refs/heads/${attempt.branch}`), (attempt.base ?? (await app.state()).base).commit)

  const receipt = app.delivered.at(-1)?.text ?? ''
  assert.match(receipt, /"status":"failed"/)
  assert.match(receipt, /"endReason":"timeout"/)
  assert.match(receipt, /"worktree":/)
  assert.match(receipt, /"verification":/)
  assert.match(receipt, /\[status: unknown\]/)
  const status = JSON.parse(await app.call('status'))
  assert.equal(status.endReason, 'timeout')
  assert.equal(status.checks.commands, 3)
  assert.match(status.verification, /\[status: unknown\]/)
})

test('a cancelled Ticket records the cancel reason and the commands it had already run', async t => {
  const { home, repo } = await project(t)
  let worktree
  const session = {
    async prompt({ cwd, emit }) {
      worktree = cwd
      await writeFile(join(cwd, 'notes.md'), '# Uncommitted\n')
      emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
      emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: 'ok\n[exit code: 0]' } } })
    },
    wait(_request, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(aborted())
        const timer = setTimeout(() => resolve({ reason: 'timeout', output: { records: [] } }), 20)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(aborted()) }, { once: true })
      })
    },
  }
  const app = host(t, { repo, home, budgetMs: 10_000, heartbeatMs: 200, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const running = (await app.state()).attempts.at(-1)
    if (running.sessions.implementer && running.worktree) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  await app.stop()
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'interrupted')
  assert.equal(attempt.endReason, 'cancelled')
  assert.deepEqual(attempt.checks, { commands: 1, failedCommands: 0 })
  assert.deepEqual(attempt.skills, [])
  assert.match(attempt.verification, /\$ npm test \[status: ok\]/)
  assert.match(attempt.error, /cancelled/i)
  assert.equal(attempt.worktree, worktree)
  assert.equal(await readFile(join(worktree, 'notes.md'), 'utf8'), '# Uncommitted\n')
  assert.equal(app.delivered.length, 0)
})

test('an execution failure records a failure reason and the verification already produced', async t => {
  const { home, repo } = await project(t)
  const session = {
    async prompt({ cwd, emit }) {
      await writeFile(join(cwd, 'notes.md'), '# Uncommitted\n')
      emit({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
      emit({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: '1 fail\n[exit code: 1]' } } })
      emit({ type: 'turn/end', data: { reason: { kind: 'error', message: 'The model route failed.' } } })
    },
    async wait() { return { reason: 'idle', output: { records: answer('stopped') } } },
  }
  const app = host(t, { repo, home, budgetMs: 5_000, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'failed')
  assert.equal(attempt.endReason, 'failed')
  assert.match(attempt.error, /did not complete \(error\)/)
  assert.deepEqual(attempt.checks, { commands: 1, failedCommands: 1 })
  assert.deepEqual(attempt.skills, [])
  assert.match(attempt.verification, /\$ npm test \[status: failed \(exit 1\)\]/)
})

test('long command output keeps every command and the unfinished results in the receipt and persisted evidence', async t => {
  const { home, repo } = await project(t)
  let worktree
  // About 1,500 characters per command: eight of them fill the old 12,000
  // character summary before the ninth command and the uncollected tenth.
  const output = step => `${`step-${step}-output `.repeat(120)}end-of-step-${step}`.slice(-1_500)
  const steps = Array.from({ length: 8 }, (_, index) => ({
    callId: `c${index + 1}`, command: `npm run check-${index + 1}`, exitCode: 0, output: output(index + 1),
  }))
  const failed = { callId: 'c9', command: 'npm test -- tdd-red', exitCode: 1, output: output(9) }
  const pending = { callId: 'c10', command: 'npm test -- tdd-green' }
  const session = {
    async prompt({ cwd, emit }) {
      worktree = cwd
      await mkdir(join(cwd, 'docs'), { recursive: true })
      await writeFile(join(cwd, 'docs', 'partial.md'), '# Partial work\n')
      emit({ type: 'tool/call', data: { callId: 's1', name: 'skill', arguments: '{"name":"tdd"}' } })
      emit({ type: 'tool/result', data: { callId: 's1', message: { toolCallId: 's1', content: 'Test-Driven Development' } } })
      for (const entry of [...steps, failed, pending]) {
        emit({ type: 'tool/call', data: { callId: entry.callId, name: 'bash', arguments: JSON.stringify({ command: entry.command }) } })
        if (entry.exitCode === undefined) continue
        emit({ type: 'tool/result', data: { callId: entry.callId,
          message: { toolCallId: entry.callId, content: `${entry.output}\n[exit code: ${entry.exitCode}]` } } })
      }
    },
    wait: waitForTimeout,
  }
  const app = host(t, { repo, home, budgetMs: 400, heartbeatMs: 100, session })
  await app.call('start', { spec: 'Spec', ticket: 'Ticket' })
  const { ticket, attempt } = await settle(app.state, 30_000)
  assert.equal(attempt.status, 'failed')
  assert.equal(attempt.endReason, 'timeout', attempt.error)
  assert.equal(attempt.checks.commands, 10)
  assert.equal(attempt.checks.failedCommands, 1)
  assert.equal(attempt.candidate, undefined)
  assert.deepEqual(attempt.reviews, {})

  const evidence = join(home, 'engineering', 'case', 'attempt-1')
  const verification = await readFile(join(evidence, 'verification.md'), 'utf8')
  const receipt = app.delivered.at(-1)?.text ?? ''
  const expected = [
    ...steps.map(entry => `$ ${entry.command} [status: ok]`),
    '$ npm test -- tdd-red [status: failed (exit 1)]',
    '$ npm test -- tdd-green [status: unknown]',
  ]
  const missing = expected.flatMap(line => [
    ...(verification.includes(line) ? [] : [`verification.md: ${line}`]),
    ...(receipt.includes(line) ? [] : [`receipt: ${line}`]),
  ])
  assert.deepEqual(missing, [], 'every command keeps its identity and real status in the receipt and verification.md')
  assert.ok(attempt.verification.length <= 12_000, `the summary stays bounded (${attempt.verification.length} characters)`)

  const record = JSON.parse(await readFile(join(evidence, 'verification.json'), 'utf8'))
  assert.deepEqual(record.commands.map(entry => [entry.index, entry.command, entry.status, entry.exitCode]), [
    ...steps.map((entry, index) => [index + 1, entry.command, 'ok', 0]),
    [9, 'npm test -- tdd-red', 'failed', 1],
    [10, 'npm test -- tdd-green', 'unknown', undefined],
  ])
  assert.deepEqual(record.counts, { ok: 8, failed: 1, aborted: 0, unknown: 1 })
  assert.ok(receipt.includes(`"attemptEvidence":${JSON.stringify(evidence)}`), 'the receipt points at the attempt evidence')

  // The worktree and branch still carry what a follow-up attempt needs.
  assert.equal(attempt.worktree, worktree)
  assert.equal(await readFile(join(worktree, 'docs/partial.md'), 'utf8'), '# Partial work\n')
  assert.equal(git(repo, 'rev-parse', `refs/heads/${attempt.branch}`), (attempt.base ?? ticket.base).commit)
})

test('a completed Implementer collects background job outcomes and leaves uncollected results unknown', async () => {
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event) },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return name ? { name } : undefined }, guard() { return () => {} } },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        const emit = data => listeners.get('session/event')?.({ id: sessionId }, data)
        const call = (callId, name, args) => emit({ type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } })
        const result = (callId, content, extra = {}) => emit({ type: 'tool/result', data: { callId, message: { toolCallId: callId, content, ...extra } } })
        call('b1', 'bash', { command: 'npm run verify' })
        result('b1', 'verification started\n[still running after 120000ms; moved to background job job-9]')
        call('j1', 'job_output', { job_id: 'job-9', wait: true })
        result('j1', 'all green\n[status: completed, exit code: 0]')
        call('b2', 'bash', { command: 'npm run e2e' })
        result('b2', 'e2e started\n[still running after 120000ms; moved to background job job-10]')
        call('j2', 'job_output', { job_id: 'job-10' })
        result('j2', '[status: killed, signal: SIGTERM]')
        call('b3', 'bash', { command: 'npm run soak' })
        result('b3', 'soak started\n[still running after 120000ms; moved to background job job-11]')
        call('b4', 'bash', { command: 'npm run endless' })
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() { return { reason: 'idle', output: { records: answer('Done') } } },
    },
    sessions: { async flush() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() {} },
  }
  const agent = {
    session: { id: 'sess', header: { cwd: '/ticket' }, append() {} },
    ctx: { tools: { restrict() { return () => {} }, guard() { return () => {} }, register() { return () => {} } } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
  const result = await run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement', prompt: 'Go',
    record: async () => {}, signal: new AbortController().signal, budgetMs: 5_000, heartbeatMs: 100 })
  assert.deepEqual(result.commands.map(entry => [entry.command, entry.status, entry.exitCode]), [
    ['npm run verify', 'ok', 0],
    ['npm run e2e', 'aborted', undefined],
    ['npm run soak', 'unknown', undefined],
    ['npm run endless', 'unknown', undefined],
  ])
  assert.match(result.verification, /\$ npm run verify \[status: ok \(background job job-9\)\]/)
  assert.match(result.verification, /\$ npm run e2e \[status: aborted \(background job job-10\)\]/)
  assert.match(result.verification, /\$ npm run soak \[status: unknown \(background job job-11\)\]/)
  assert.match(result.verification, /\$ npm run endless \[status: unknown\]/)
  assert.match(result.verification, /Verification evidence: 1 completed, 0 failed, 1 aborted, 2 unknown/)
})
