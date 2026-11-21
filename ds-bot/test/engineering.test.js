import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../src/host/engineering.js'
import { reviewResult, sessionRunner } from '../src/host/engineering-sessions.js'

async function storedTicket(t, status) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-state-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'engineering', 'case')
  const state = join(directory, 'state.json')
  const repo = join(home, 'project')
  const ticket = { id: 'case', owner: 'main', project: { repo }, base: { commit: 'base' }, spec: 'Spec', body: 'Ticket', attempts: [
    { number: 1, runId: 'old-run', status, stage: 'implementation', sessions: { implementer: 'legacy-task' } },
  ] }
  await mkdir(directory, { recursive: true })
  await writeFile(state, JSON.stringify(ticket))
  const archived = []
  function open({ readOnly = false, configured = true } = {}) {
    let tool
    let guard
    const hooks = new Map()
    const ctx = {
      tools: { register(definition) { if (definition.name === 'engineering_ticket') tool = definition }, guard(handler) { guard = handler } },
      on(name, handler) { hooks.set(name, handler) }, effect() {},
      workspaceRegistry: { async archiveSession(id, options) { archived.push({ id, options }) } },
    }
    install({ ctx, config: { engineering: configured ? { repo } : undefined }, home,
      chatOwners: new Map([['chat', 'main']]), isMain: id => id === 'main',
      refresh: async () => {}, readOnly: () => readOnly ? 'Another Host owns this Bot home.' : undefined, ownsHomeLock: () => !readOnly,
      warn: assert.fail })
    return { guard, hooks, call: (action, args) => tool.execute({ action, ...(action === 'overview' ? {} : { id: 'case' }), ...args }, { agent: { id: 'chat' } }) }
  }
  async function put(overrides) {
    const target = join(home, 'engineering', overrides.id)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'state.json'), JSON.stringify({ ...ticket, ...overrides }))
  }
  return { open, archived, home, repo, put, read: async () => JSON.parse(await readFile(state, 'utf8')) }
}

test('project overview reads fresh Ticket summaries for this Main and configured repository', async t => {
  const { open, repo, put, archived, read } = await storedTicket(t, 'running')
  const { call } = open({ readOnly: true })
  await put({ id: 'other-main', owner: 'another-main' })
  await put({ id: 'other-project', project: { repo: join(repo, 'other') } })
  const snapshot = JSON.parse(await call('overview'))
  assert.equal(snapshot.repo, repo)
  assert.equal(snapshot.tracker, join(repo, '.scratch'))
  assert.deepEqual(snapshot.tickets, [{ id: 'case', attempt: 1, status: 'running', stage: 'implementation' }])
  assert.deepEqual(archived, [])
  assert.equal((await read()).attempts[0].status, 'running')
  await put({ id: 'case', attempts: [{ number: 1, status: 'rework', stage: 'review', candidate: 'candidate' }] })
  assert.deepEqual(JSON.parse(await call('overview')).tickets,
    [{ id: 'case', attempt: 1, status: 'rework', stage: 'review', candidate: 'candidate' }])
})

test('the first writable project overview reconciles abandoned standalone and batch work', async t => {
  const { open, archived, home, repo, put, read } = await storedTicket(t, 'running')
  const directory = join(home, 'engineering', '.specs', 'batch')
  const path = join(directory, 'state.json')
  const batch = { id: 'batch', owner: 'main', project: { repo }, status: 'running', stage: 'integration',
    tickets: [{ id: 'member' }], integrated: {}, failures: {} }
  await mkdir(directory, { recursive: true })
  await writeFile(path, JSON.stringify(batch))
  await put({ id: 'member', batch: batch.id, attempts: [
    { number: 1, runId: 'old-member', status: 'running', stage: 'implementation', sessions: { implementer: 'batch-worker' } },
  ] })
  const snapshot = JSON.parse(await open({ readOnly: true }).call('overview'))
  assert.deepEqual(snapshot.tickets.map(ticket => ticket.status), ['running', 'running'])
  assert.equal(snapshot.batches[0].status, 'running')
  assert.deepEqual(archived, [])

  const { call } = open()
  const replies = await Promise.all([call('overview'), call('overview')])
  for (const text of replies) {
    const state = JSON.parse(text)
    assert.deepEqual(state.tickets.map(ticket => [ticket.id, ticket.status]), [['case', 'interrupted'], ['member', 'interrupted']])
    assert.deepEqual(state.batches, [{ id: 'batch', status: 'interrupted', stage: 'integration' }])
  }
  assert.equal((await read()).attempts[0].status, 'interrupted')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).status, 'interrupted')
  assert.deepEqual(archived.map(({ id }) => id).sort(), ['batch-worker', 'legacy-task'])
})

test('rework refuses missing and stale attempt numbers explicitly', async t => {
  const { open, read } = await storedTicket(t, 'rework')
  const { call } = open()
  await assert.rejects(call('rework'), /requires the current attempt number/)
  await assert.rejects(call('rework', { attempt: 2 }), /Attempt 1 is current/)
  assert.equal((await read()).attempts.length, 1)
})

test('only the writable Host reconciles an abandoned run and archives its task sessions', async t => {
  const { open, archived, read } = await storedTicket(t, 'running')
  assert.equal(JSON.parse(await open({ readOnly: true }).call('status')).status, 'running')
  assert.equal((await read()).attempts[0].status, 'running')
  assert.deepEqual(archived, [])
  const report = JSON.parse(await open().call('status'))
  assert.equal(report.status, 'interrupted')
  assert.equal(report.stage, 'implementation')
  assert.equal((await read()).attempts[0].status, 'interrupted')
  assert.deepEqual(archived, [{ id: 'legacy-task', options: { stopActivity: true } }])
})

test('stored engineering task sessions stay closed after a Host restart', async t => {
  const { open } = await storedTicket(t, 'running')
  const { hooks, guard } = open({ configured: false })
  const preStep = hooks.get('agent/pre-step')
  const next = async () => ({ kind: 'enter', messages: [] })
  for (const id of ['legacy-task', 'session-engineering-9a4cd2e2-c0e4-46db-9337-19a9e9230479']) {
    const agent = { id }
    assert.deepEqual(await preStep({ agent }, next), { kind: 'reject' })
    assert.match(guard({ agent, name: 'skill' }), /unavailable/)
  }
  assert.equal((await preStep({ agent: { id: 'chat' } }, next)).kind, 'enter')
  assert.equal(guard({ agent: { id: 'chat' }, name: 'skill' }), undefined)
})

test('engineering intake is opt-in and available only in a Main Bot own chat', async () => {
  const registrations = new Map()
  let section
  const ctx = {
    tools: {
      register(definition, options) { registrations.set(definition.name, { definition, options }); return () => {} },
      guard() {},
    },
    on() {},
    systemPrompt: { section(options) { section = options } },
    effect(installEffect) { installEffect() },
  }
  const runtime = {
    ctx, config: {}, home: '/unused', load: async () => {}, refresh: async () => {},
    chatOwners: new Map([['current-main', 'main'], ['worker', 'worker']]),
    isMain: id => id === 'main',
  }
  install(runtime)
  assert.equal(registrations.size, 0)
  runtime.config.engineering = { repo: '/unused', worktrees: '/unused-worktrees', sourceFiles: ['index.js'], testFiles: ['index.test.js'] }
  install(runtime)
  const { definition, options } = registrations.get('engineering_ticket')
  assert.equal(await options.when({ agent: { id: 'current-main' } }), true)
  assert.equal(await options.when({ agent: { id: 'worker' } }), false)
  assert.equal(await options.when({ agent: { id: 'main-in-a-group' } }), false)
  await assert.rejects(definition.execute({ action: 'status', id: 'case' }, { agent: { id: 'worker' } }), /Main Bot/)
  await assert.rejects(definition.execute({ action: 'overview' }, { agent: { id: 'worker' } }), /Main Bot/)
  await assert.rejects(definition.execute({ action: 'status' }, { agent: { id: 'current-main' } }), /Ticket slug/)
  assert.equal(section.text({ agent: { id: 'worker' } }), '')
  const guidance = section.text({ agent: { id: 'current-main' } })
  assert.match(guidance, /engineering_ticket overview/)
  assert.match(guidance, /scope correction/)
  assert.match(guidance, /When a milestone settles/)
})

test('each review must give a structured, unambiguous verdict', () => {
  assert.deepEqual(reviewResult('{"verdict":"pass","findings":[]}'), { verdict: 'pass', findings: [] })
  assert.deepEqual(reviewResult('{"verdict":"rework","findings":["index.js:7 uses let without reassignment"]}'), {
    verdict: 'rework', findings: ['index.js:7 uses let without reassignment'],
  })
  assert.throws(() => reviewResult('It looks good.'), /valid review/)
  assert.throws(() => reviewResult('{"verdict":"pass","findings":["Blocking violation"]}'), /valid review/)
  assert.throws(() => reviewResult('{"verdict":"rework","findings":[]}'), /valid review/)
})

test('a task that cannot be archived cancels the turn and keeps its tool guard closed', async () => {
  let guard
  let cancelled
  let recorded
  const ctx = {
    on() { return () => {} },
    tools: { get() {}, guard() {} },
    sessionController: {
      async create({ sessionId }) {
        assert.match(sessionId, /^session-engineering-/)
        assert.equal(sessionId, recorded)
        return { sessionId }
      },
      async prompt() {},
      async wait() { return { reason: 'timeout' } },
      async cancel({ sessionId }) { cancelled = sessionId },
    },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() { throw new Error('archive failed') } },
  }
  const agent = {
    session: { header: { cwd: '/ticket' } },
    ctx: { tools: {
      restrict() { return () => {} },
      guard(handler) { guard = handler; return () => { guard = undefined } },
      register() { return () => {} },
    } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
  await assert.rejects(run({ title: 'Case', cwd: '/ticket', route: {}, prompt: 'Perform the case',
    tools: [{ name: 'ticket_file' }], record: async id => { recorded = id }, signal: new AbortController().signal }), /archive failed/)
  assert.equal(cancelled, recorded)
  assert.match(guard?.({ name: 'ticket_file' }) ?? '', /unavailable/)
  assert.match(guard?.({ name: 'bash' }) ?? '', /unavailable/)
})
