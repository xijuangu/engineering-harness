import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dialogue } from '../dev/engineering-fixture.mjs'
import { engineeringReply } from '../dev/engineering-mock.mjs'
import { initialEngineeringProject, install } from '../src/host/engineering.js'
import { reviewPair, reviewResult, sessionRunner } from '../src/host/engineering-sessions.js'

async function storedTicket(t, status) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-state-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'engineering', 'case')
  const state = join(directory, 'state.json')
  const repoRaw = join(home, 'project')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'README.md'), '# Fixture\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Fixture'])
  const repo = await realpath(repoRaw)
  const ticket = { id: 'case', owner: 'main', project: { repo }, base: { commit: 'base' }, spec: 'Spec', body: 'Ticket', attempts: [
    { number: 1, runId: 'old-run', status, stage: 'implementation', sessions: { implementer: 'legacy-task' } },
  ] }
  await mkdir(directory, { recursive: true })
  await writeFile(state, JSON.stringify(ticket))
  const archived = []
  function open({ readOnly = false, configured = true, ownsLock = !readOnly, warn = assert.fail, runtime = {} } = {}) {
    let tool
    let guard
    const hooks = new Map()
    const ctx = {
      tools: { register(definition) { if (definition.name === 'engineering_ticket') tool = definition }, guard(handler) { guard = handler } },
      on(name, handler) { hooks.set(name, handler) }, effect() {},
      workspaceRegistry: { async archiveSession(id, options) { archived.push({ id, options }) } },
    }
    const rt = { ctx, config: { engineering: configured ? { repo } : undefined }, home,
      chatOwners: new Map([['chat', 'main']]), isMain: id => id === 'main',
      refresh: async () => {}, readOnly: () => readOnly ? 'Another Host owns this Bot home.' : undefined, ownsHomeLock: () => ownsLock,
      warn, ...runtime }
    install(rt)
    return { rt, guard, hooks, call: (action, args, signal) => tool.execute({ action, ...(action === 'overview' ? {} : { id: 'case' }), ...args }, { agent: { id: 'chat' }, signal }) }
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
  const [updated] = JSON.parse(await call('overview')).tickets
  assert.equal(updated.delivery.state, 'blocked')
  const { delivery, ...summary } = updated
  assert.deepEqual(summary, { id: 'case', attempt: 1, status: 'rework', stage: 'review', candidate: 'candidate' })
})

test('overview keeps work ahead of merged history and can reach every Ticket', async t => {
  const { open, put } = await storedTicket(t, 'delivered')
  const { call } = open({ readOnly: true })
  for (let i = 0; i < 30; i++) {
    await put({ id: 'archive-' + i, merge: { mergeCommit: 'a'.repeat(40) } })
  }
  const first = JSON.parse(await call('overview'))
  assert.equal(first.tickets[0].id, 'case', 'unmerged work comes first')
  assert.equal(first.remaining, 7)
  assert.equal(typeof first.nextCursor, 'string')
  assert.equal(first.tickets.length, 24)
  const last = JSON.parse(await call('overview', { cursor: first.nextCursor }))
  assert.equal(last.tickets.length, 7)
  assert.equal(last.nextCursor, undefined)
  assert.equal(new Set([...first.tickets, ...last.tickets].map(t => t.id)).size, 31)
})

test('a history cursor cannot cross to another project with the same Ticket order', async t => {
  async function list() {
    const { open, put } = await storedTicket(t, 'delivered')
    const { call } = open({ readOnly: true })
    for (let i = 0; i < 50; i++) await put({ id: 'entry-' + i })
    return async args => JSON.parse(await call('overview', args))
  }
  const a = await list()
  const b = await list()
  const first = await a()
  await assert.rejects(b({ cursor: first.nextCursor }), /changed.*first page/i)
  await assert.rejects(a({ cursor: '24' }), /invalid/i)
  const second = await a({ cursor: first.nextCursor })
  const third = await a({ cursor: second.nextCursor })
  assert.equal(third.tickets.length, 3)
  assert.equal(third.nextCursor, undefined)
  assert.equal(new Set([first, second, third].flatMap(page => page.tickets.map(ticket => ticket.id))).size, 51)
})

test('a changed work list cannot silently skip a Ticket between overview pages', async t => {
  const { open, put } = await storedTicket(t, 'delivered')
  const { call } = open({ readOnly: true })
  for (let i = 0; i < 24; i++) await put({ id: 'ticket-' + String(i).padStart(2, '0') })
  const first = JSON.parse(await call('overview'))
  assert.equal(first.remaining, 1)
  assert.equal(first.tickets[0].id, 'case')
  await put({ id: 'case', merge: { mergeCommit: 'a'.repeat(40) } })
  await assert.rejects(call('overview', { cursor: first.nextCursor }), /changed.*first page/i)
  const updated = JSON.parse(await call('overview'))
  assert.ok(updated.tickets.some(item => item.id === 'ticket-23'))
  const last = JSON.parse(await call('overview', { cursor: updated.nextCursor }))
  assert.deepEqual(last.tickets.map(item => item.id), ['case'])
})

test('a settled Ticket keeps its reply pending until Chief can receive it after a restart', async t => {
  const { open, put, read, home, repo } = await storedTicket(t, 'failed')
  await put({ id: 'case', attempts: [{
    number: 1, runId: 'old-run', status: 'failed', stage: 'implementation',
    work: 'old-run', workParent: 'old-run:ticket', bots: { implementer: 'implementer' },
  }] })
  const works = { 'old-run': { from: 'main', to: 'implementer' }, 'old-run:ticket': { open: ['old-run'] } }
  const deliveryIds = []
  const roots = []
  const runtime = {
    state: { works },
    botOf: id => ({ name: id }),
    closeWork: id => { delete works[id] },
    deliver: async ({ exchangeId, fromId, toId, text }) => {
      roots.push(JSON.parse(text.split('\n').at(-1)).repo)
      assert.equal(fromId, 'implementer')
      assert.equal(toId, 'main')
      deliveryIds.push(exchangeId)
      if (deliveryIds.length === 1) throw new Error('Chief is temporarily unavailable.')
    },
  }
  const first = open({ runtime, warn() {} })
  await first.call('status')
  const receipt = (await read()).attempts[0].receipt
  assert.ok(receipt?.exchangeId, 'a terminal state with a live wait recovers its receipt')
  assert.equal(receipt.deliveredAt, undefined)
  const alias = join(home, 'project-alias')
  await symlink(repo, alias, 'junction')
  await put({ ...await read(), project: { repo: alias }, base: { repo, commit: 'base' } })
  const restarted = open({ runtime })
  await restarted.rt.engineering.recover()
  assert.deepEqual(roots, [repo, repo])
  assert.deepEqual(deliveryIds, [receipt.exchangeId, receipt.exchangeId])
  assert.ok((await read()).attempts[0].receipt.deliveredAt)
  assert.deepEqual(works, {})
  await restarted.call('status')
  assert.equal(deliveryIds.length, 2)
})

test('a Host restart records the interrupted Ticket for the next Chief turn', async t => {
  const { open, put, read, archived } = await storedTicket(t, 'running')
  await put({ id: 'case', attempts: [{
    number: 1, runId: 'old-run', status: 'running', stage: 'implementation',
    work: 'old-run', workParent: 'old-run:ticket', bots: { implementer: 'implementer' },
    sessions: { implementer: 'old-task' },
  }] })
  const works = { 'old-run': { from: 'main', to: 'implementer' }, 'old-run:ticket': { open: ['old-run'] } }
  const deliveries = []
  const { rt, call } = open({ runtime: {
    state: { works },
    botOf: id => ({ name: id }),
    closeWork: id => { delete works[id] },
    deliver: async receipt => { deliveries.push(receipt) },
  } })
  await rt.engineering.recover()
  const attempt = (await read()).attempts[0]
  assert.equal(attempt.status, 'interrupted')
  assert.equal(attempt.receipt, undefined)
  assert.deepEqual(archived.map(record => record.id), ['old-task'])
  assert.deepEqual(works, {})
  assert.equal(JSON.parse(await call('status')).status, 'interrupted')
  assert.deepEqual(deliveries, [])
})

test('the scripted model sends only the SHA attached to the merge request', () => {
  const expectedCommit = 'a'.repeat(40)
  const repo = '/tmp/project area'
  const content = [`Context ${'b'.repeat(40)}`, `${dialogue.merge} ${expectedCommit} ${JSON.stringify(repo)}`, 'Current project'].join('\n')
  const [reply] = engineeringReply([{ role: 'user', content }], new Set(), '')
  assert.equal(reply.input.expectedCommit, expectedCommit)
  assert.equal(reply.input.repo, repo)
})

test('the scripted model reads an engineering receipt followed by DSH session context', () => {
  for (const [kind, sender, expected] of [
    ['Ticket', 'Implementer', 'Engineering ticket issue-code delivered. Candidate pinned.'],
    ['Spec', 'Merger', 'Engineering Spec issue-code delivered. Commit pinned.'],
  ]) {
    const content = [
      `[Reply from ${sender}]`,
      `Engineering ${kind} settled. Report the verified state to the user.`,
      JSON.stringify({ id: 'issue-code', status: 'delivered', candidate: 'pinned', commit: 'pinned' }),
      'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:3000".',
    ].join('\n')
    assert.deepEqual(engineeringReply([{ role: 'user', content }], new Set(), ''), [{ type: 'text', text: expected }])
  }
})

test('an aborted first overview does not lose the startup project', async t => {
  const { open, home, repo } = await storedTicket(t, 'delivered')
  const { call } = open()
  await call('overview', {}, AbortSignal.abort())
  assert.equal(JSON.parse(await call('overview')).repo, repo)
  const stored = JSON.parse(await readFile(join(home, 'engineering', 'projects.json'), 'utf8'))
  assert.equal(stored.projects[repo].repo, repo)
})

test('the startup project can be read without writing the registry on a Host without the home lock', async t => {
  const { open, home, repo } = await storedTicket(t, 'delivered')
  const warnings = []
  const { call } = open({ ownsLock: false, warn: (...args) => warnings.push(args) })
  assert.equal(JSON.parse(await call('overview')).repo, repo)
  await assert.rejects(readFile(join(home, 'engineering', 'projects.json')), { code: 'ENOENT' })
  assert.deepEqual(warnings, [])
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

test('engineering tools mount for Main Bot without static config and stay scoped to Main own chat', async () => {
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
  assert.ok(registrations.has('engineering_project'))
  assert.ok(registrations.has('engineering_ticket'))
  assert.ok(registrations.has('engineering_spec'))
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
  assert.match(guidance, /optional improvements .*separate/i)
  assert.match(guidance, /current Git .*external/i)
  assert.match(guidance, /nextCursor/)
  assert.match(guidance, /fresh checkout/)
  assert.match(guidance, /regression test.*expected result.*one-off/i)
  assert.match(guidance, /decisions .*superseded/i)
  assert.match(guidance, /batch.*new .*batch/i)
  assert.match(guidance, /grilling.*before.*implementation.*no installation/i)
  assert.match(guidance, /one .*decision.*defaults/i)
  assert.match(guidance, /delegated.*choose/i)
  assert.match(guidance, /user-visible.*implementation choices/i)
  assert.match(guidance, /publication.*out of .*content/i)
  assert.match(guidance, /diagnosing-bugs.*reproduce/i)
})

test('engineering roles follow the formal Ticket stage and keep Main identity', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-roles-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'README.md'), '# Fixture\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Fixture'])
  const repo = await realpath(repoRaw)
  const ticketDir = join(home, 'engineering', 'roles-ticket')
  const batchDir = join(home, 'engineering', '.specs', 'roles-batch')
  const writeTicket = attempts => writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'roles-ticket', owner: 'main', project: { repo }, base: { commit: 'base' }, spec: 'Spec', body: 'Ticket', attempts,
  }))
  const writeBatch = review => writeFile(join(batchDir, 'state.json'), JSON.stringify({
    id: 'roles-batch', owner: 'main', project: { repo }, base: { repo, commit: 'base' }, branch: 'engineering/spec-roles-batch',
    status: 'running', stage: 'review', tickets: [], integrated: {}, failures: {}, review,
  }))
  await mkdir(ticketDir, { recursive: true })
  await mkdir(batchDir, { recursive: true })
  await writeTicket([{ number: 1, runId: 'r1', status: 'running', stage: 'implementation', sessions: { implementer: 'session-impl' } }])
  const runtime = {
    ctx: { tools: { register() {}, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: { engineering: { repo } }, home, chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
    botOf: () => ({ name: 'Chief', role: 'Chief of Staff' }), chatOf: () => 'main-chat', workDirOf: () => repo,
    readOnly: () => 'Another Host owns this Bot home.', ownsHomeLock: () => false, load: async () => {}, refresh: async () => {}, warn() {},
  }
  install(runtime)

  const first = await runtime.engineering.state('main')
  assert.equal(first.roles.repo, repo)
  assert.equal(first.roles.main.id, 'main')
  assert.equal(first.roles.main.name, 'Chief')
  assert.equal(first.roles.main.sessionId, 'main-chat')
  // The roster: Chief plus every confirmed role, with no Bots prepared on a
  // read-only Host, so the work of each role still shows against its own row.
  const rowsOf = roles => roles.items.map(({ id, state, work }) => ({ id, state, work }))
  assert.deepEqual(first.roles.items.map(item => item.id),
    ['main', 'implementer', 'standards', 'spec', 'verifier', 'merger', 'researcher', 'prototyper', 'debugger', 'architect'])
  assert.deepEqual(rowsOf(first.roles), [
    { id: 'main', state: 'ready', work: [] },
    { id: 'implementer', state: 'working', work: [
      { kind: 'ticket', id: 'roles-ticket', attempt: 1, stage: 'implementation', session: 'session-impl' },
    ] },
    ...['standards', 'spec', 'verifier', 'merger', 'researcher', 'prototyper', 'debugger', 'architect']
      .map(id => ({ id, state: 'ready', work: [] })),
  ])

  await writeTicket([{ number: 1, runId: 'r1', status: 'running', stage: 'review', sessions: {
    implementer: 'session-impl', standards: 'session-standards', spec: 'session-spec',
  } }])
  const review = await runtime.engineering.state('main')
  assert.equal(review.roles.items[1].state, 'ready')
  assert.deepEqual(review.roles.items[2].work, [
    { kind: 'ticket', id: 'roles-ticket', attempt: 1, stage: 'review', session: 'session-standards' },
  ])
  assert.deepEqual(review.roles.items[3].work, [
    { kind: 'ticket', id: 'roles-ticket', attempt: 1, stage: 'review', session: 'session-spec' },
  ])

  await writeBatch({ commit: 'integrated', sessions: { standards: 'batch-standards', spec: 'batch-spec' }, reviews: {} })
  const batch = await runtime.engineering.state('main')
  assert.deepEqual(batch.roles.items[2].work, [
    { kind: 'ticket', id: 'roles-ticket', attempt: 1, stage: 'review', session: 'session-standards' },
    { kind: 'batch', id: 'roles-batch', stage: 'review', session: 'batch-standards' },
  ])
  assert.deepEqual(batch.roles.items[3].work.map(work => work.kind), ['ticket', 'batch'])

  await rm(batchDir, { recursive: true, force: true })
  await writeTicket([{ number: 1, runId: 'r1', status: 'delivered', stage: 'delivered', candidate: 'candidate',
    sessions: { implementer: 'session-impl', standards: 'session-standards', spec: 'session-spec' } }])
  const settled = await runtime.engineering.state('main')
  assert.deepEqual(settled.roles.items.map(item => item.state), Array(10).fill('ready'))
  assert.equal(settled.roles.main.sessionId, 'main-chat')
})

test('engineering roles stop working on each review axis once its verdict is recorded', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-role-axes-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'README.md'), '# Fixture\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Fixture'])
  const repo = await realpath(repoRaw)
  const ticketDir = join(home, 'engineering', 'axes-ticket')
  const batchDir = join(home, 'engineering', '.specs', 'axes-batch')
  const writeTicket = attempt => writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'axes-ticket', owner: 'main', project: { repo }, base: { commit: 'base' }, spec: 'Spec', body: 'Ticket', attempts: [attempt],
  }))
  const writeBatch = review => writeFile(join(batchDir, 'state.json'), JSON.stringify({
    id: 'axes-batch', owner: 'main', project: { repo }, base: { repo, commit: 'base' }, branch: 'engineering/spec-axes-batch',
    status: 'running', stage: 'review', tickets: [], integrated: {}, failures: {}, review,
  }))
  await mkdir(ticketDir, { recursive: true })
  await mkdir(batchDir, { recursive: true })
  const mount = () => {
    const runtime = {
      ctx: { tools: { register() {}, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
      config: { engineering: { repo } }, home, chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
      botOf: () => ({ name: 'Chief', role: 'Chief of Staff' }), chatOf: () => 'main-chat', workDirOf: () => repo,
      readOnly: () => 'Another Host owns this Bot home.', ownsHomeLock: () => false, load: async () => {}, refresh: async () => {}, warn() {},
    }
    install(runtime)
    return runtime
  }
  const runtime = mount()
  const roleOf = async (runtime, id) => (await runtime.engineering.state('main')).roles.items.find(item => item.id === id)
  // The four roles this fixture drives; every other roster row stays ready.
  const statesOf = async () => (await runtime.engineering.state('main')).roles.items.slice(0, 4).map(item => item.state)
  const passed = { verdict: 'pass', findings: [] }
  const reviewAttempt = reviews => ({
    number: 1, runId: 'r1', status: 'running', stage: 'review',
    sessions: { implementer: 'impl-session', standards: 'standards-session', spec: 'spec-session' }, reviews,
  })

  // Both reviewers work on the same Ticket attempt.
  await writeTicket(reviewAttempt({}))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'working', 'working'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work,
    [{ kind: 'ticket', id: 'axes-ticket', attempt: 1, stage: 'review', session: 'standards-session' }])
  assert.deepEqual((await roleOf(runtime, 'spec')).work,
    [{ kind: 'ticket', id: 'axes-ticket', attempt: 1, stage: 'review', session: 'spec-session' }])

  // Standards submitted its verdict; Spec is still reviewing.
  await writeTicket(reviewAttempt({ standards: { verdict: 'rework', findings: ['finding'] } }))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'ready', 'working'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work, [])
  assert.deepEqual((await roleOf(runtime, 'spec')).work,
    [{ kind: 'ticket', id: 'axes-ticket', attempt: 1, stage: 'review', session: 'spec-session' }])

  // The other order: Spec submitted first, Standards is still reviewing.
  await writeTicket(reviewAttempt({ spec: passed }))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'working', 'ready'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work,
    [{ kind: 'ticket', id: 'axes-ticket', attempt: 1, stage: 'review', session: 'standards-session' }])
  assert.deepEqual((await roleOf(runtime, 'spec')).work, [])

  // Both verdicts are in before the attempt status settles.
  await writeTicket(reviewAttempt({ standards: passed, spec: passed }))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'ready', 'ready'])

  // A Spec batch follows the same per-axis rule.
  await rm(ticketDir, { recursive: true, force: true })
  const batchReview = reviews => ({ commit: 'integrated', sessions: { standards: 'batch-standards', spec: 'batch-spec' }, reviews })
  await writeBatch(batchReview({}))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'working', 'working'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work,
    [{ kind: 'batch', id: 'axes-batch', stage: 'review', session: 'batch-standards' }])

  await writeBatch(batchReview({ standards: { verdict: 'rework', findings: ['finding'] } }))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'ready', 'working'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work, [])
  assert.deepEqual((await roleOf(runtime, 'spec')).work,
    [{ kind: 'batch', id: 'axes-batch', stage: 'review', session: 'batch-spec' }])

  await writeBatch(batchReview({ spec: passed }))
  assert.deepEqual(await statesOf(), ['ready', 'ready', 'working', 'ready'])
  assert.deepEqual((await roleOf(runtime, 'standards')).work,
    [{ kind: 'batch', id: 'axes-batch', stage: 'review', session: 'batch-standards' }])

  // A restarted Host reads the same project roles and the same Main chat.
  await writeBatch(batchReview({}))
  const restarted = mount()
  const restartedRoles = (await restarted.engineering.state('main')).roles
  assert.deepEqual(restartedRoles.items.slice(0, 4).map(item => item.state), ['ready', 'ready', 'working', 'working'])
  assert.equal(restartedRoles.repo, repo)
  assert.equal(restartedRoles.main.sessionId, 'main-chat')
  assert.equal(restartedRoles.main.name, 'Chief')
})

test('multi-project registry persists across restarts and follows Main working folder switches', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-projects-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const makeRepo = async name => {
    const dir = join(home, name)
    await mkdir(dir)
    await writeFile(join(dir, 'README.md'), `# ${name}\n`)
    execFileSync('git', ['-C', dir, 'init', '-q'])
    execFileSync('git', ['-C', dir, 'add', '.'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
    return realpath(dir)
  }
  const repoA = await makeRepo('repo-a')
  const repoB = await makeRepo('repo-b')
  let mainWorkDir
  let canMove = true
  const mount = () => {
    const tools = new Map()
    const ctx = { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {} }
    install({
      ctx, config: {}, home,
      chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
      workDirOf: () => mainWorkDir,
      botOf: () => ({ name: 'Main', workDir: mainWorkDir }),
      cleanWorkDir: realpath,
      sessionsOfBot: () => ['main-chat'],
      approveFolder: async () => { if (!canMove) throw new Error('Working folder access denied.') },
      updateBot: async (_owner, { workDir }) => { mainWorkDir = workDir },
      load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
    })
    return (name, args) => tools.get(name).execute(args, { agent: { id: 'main-chat' }, signal: new AbortController().signal })
  }

  let call = mount()
  const emptyOverview = JSON.parse(await call('engineering_ticket', { action: 'overview' }))
  assert.equal(emptyOverview.repo, null)
  assert.equal(emptyOverview.needsProject, true)

  const regA = JSON.parse(await call('engineering_project', { action: 'register', repo: repoA }))
  assert.equal(regA.activeRepo, repoA)
  assert.ok(!regA.project.worktrees.startsWith(repoA))

  const regB = JSON.parse(await call('engineering_project', { action: 'register', repo: repoB, select: false }))
  assert.equal(regB.activeRepo, repoA)
  assert.equal(regB.projects.length, 2)

  // Persists across restart
  call = mount()
  const listed = JSON.parse(await call('engineering_project', { action: 'list' }))
  assert.equal(listed.activeRepo, repoA)
  assert.equal(listed.projects.length, 2)

  // Main working folder switch selects repoB automatically
  mainWorkDir = repoB
  const overviewB = JSON.parse(await call('engineering_ticket', { action: 'overview' }))
  assert.equal(overviewB.repo, repoB)

  canMove = false
  await assert.rejects(call('engineering_project', { action: 'select', repo: repoA }), /access denied/)
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'overview' })).repo, repoB)
  canMove = true
  await call('engineering_project', { action: 'select', repo: repoA })
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'overview' })).repo, repoA)
  assert.equal(mainWorkDir, repoA)

  const removed = JSON.parse(await call('engineering_project', { action: 'remove', repo: repoB }))
  assert.equal(removed.projects.length, 1)
  assert.equal(removed.projects[0].repo, repoA)
})

test('the startup seed canonicalizes, updates stored config, and runtime removal sticks until an explicit restart seed', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-seed-'))
  t.after(async () => {
    delete process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT
    await rm(home, { recursive: true, force: true })
  })
  const makeRepo = async name => {
    const dir = join(home, name)
    await mkdir(dir)
    await writeFile(join(dir, 'README.md'), `# ${name}\n`)
    execFileSync('git', ['-C', dir, 'init', '-q'])
    execFileSync('git', ['-C', dir, 'add', '.'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
    return realpath(dir)
  }
  const repo = await makeRepo('repo')
  const alias = join(home, 'alias')
  await symlink(repo, alias)
  const oldWorktrees = join(home, 'old-worktrees')
  const seedWorktrees = join(home, 'seed-worktrees')
  const registryPath = join(home, 'engineering', 'projects.json')
  await mkdir(join(home, 'engineering'), { recursive: true })
  await writeFile(registryPath, JSON.stringify({
    activeByOwner: {}, projects: { [repo]: { repo, worktrees: oldWorktrees, name: 'Stale', updatedAt: 1 } },
  }))
  let mainWorkDir = repo
  const mount = (configured, initial = '') => {
    process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT = initial
    const tools = new Map()
    const ctx = { tools: { register(definition) { tools.set(definition.name, definition) }, guard() {} }, on() {}, effect() {} }
    install({
      ctx, config: configured ? { engineering: configured } : {}, home,
      chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
      workDirOf: () => mainWorkDir,
      botOf: () => ({ name: 'Main', workDir: mainWorkDir }),
      cleanWorkDir: async path => (path ? realpath(path) : undefined),
      sessionsOfBot: () => ['main-chat'],
      approveFolder: async () => {},
      updateBot: async (_owner, patch) => {
        if (patch.workDir !== undefined) mainWorkDir = patch.workDir === '' ? undefined : patch.workDir
      },
      load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
    })
    return (name, args) => tools.get(name).execute(args, { agent: { id: 'main-chat' }, signal: new AbortController().signal })
  }

  let call = mount(undefined, JSON.stringify({ repo: alias, worktrees: seedWorktrees, name: 'Seed' }))
  const listed = JSON.parse(await call('engineering_project', { action: 'list' }))
  assert.equal(listed.projects.length, 1)
  assert.equal(listed.projects[0].repo, repo)
  assert.equal(listed.projects[0].worktrees, seedWorktrees)
  assert.equal(listed.projects[0].name, 'Seed')
  const stored = JSON.parse(await readFile(registryPath, 'utf8'))
  assert.equal(stored.projects[repo].worktrees, seedWorktrees)
  assert.equal(stored.projects[repo].name, 'Seed')

  // A runtime registration for the same repository wins over the stored seed.
  const runtimeWorktrees = join(home, 'runtime-worktrees')
  const updated = JSON.parse(await call('engineering_project', {
    action: 'register', repo, worktrees: runtimeWorktrees, name: 'Runtime',
  }))
  assert.equal(updated.project.name, 'Runtime')
  assert.equal(JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees, runtimeWorktrees)

  const removed = JSON.parse(await call('engineering_project', { action: 'remove', repo }))
  assert.deepEqual(removed.projects, [])
  assert.equal(mainWorkDir, undefined, 'removing the active project also leaves its working folder')
  assert.deepEqual(JSON.parse(await call('engineering_project', { action: 'list' })).projects, [])
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'overview' })).repo, null)
  assert.deepEqual(JSON.parse(await readFile(registryPath, 'utf8')).projects, {})

  // An explicitly supplied initial project is registered again on the next start.
  call = mount(undefined, JSON.stringify({ repo: alias, worktrees: seedWorktrees, name: 'Seed' }))
  assert.equal(JSON.parse(await call('engineering_project', { action: 'list' })).projects.length, 1)
  await call('engineering_project', { action: 'remove', repo })
  // Without that initial project, a restart keeps the runtime removal.
  call = mount(undefined, '')
  assert.deepEqual(JSON.parse(await call('engineering_project', { action: 'list' })).projects, [])
})

test('the launcher initial project overrides static engineering config; an empty value keeps it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-env-'))
  t.after(async () => {
    delete process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT
    await rm(root, { recursive: true, force: true })
  })
  const makeRepo = async name => {
    const dir = join(root, name)
    await mkdir(dir)
    await writeFile(join(dir, 'README.md'), `# ${name}\n`)
    execFileSync('git', ['-C', dir, 'init', '-q'])
    execFileSync('git', ['-C', dir, 'add', '.'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
    return realpath(dir)
  }
  const configuredRepo = await makeRepo('configured')
  const initialRepo = await makeRepo('initial')
  const mount = home => {
    const tools = new Map()
    const ctx = { tools: { register(definition) { tools.set(definition.name, definition) }, guard() {} }, on() {}, effect() {} }
    install({
      ctx, config: { engineering: { repo: configuredRepo } }, home,
      chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
      botOf: () => ({ name: 'Main', workDir: configuredRepo }), cleanWorkDir: async path => path,
      sessionsOfBot: () => ['main-chat'], approveFolder: async () => {}, updateBot: async () => {},
      load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
    })
    return args => tools.get('engineering_project').execute(args, { agent: { id: 'main-chat' }, signal: new AbortController().signal })
  }

  process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT = JSON.stringify({ repo: initialRepo })
  const initial = JSON.parse(await mount(join(root, 'initial-home'))({ action: 'list' }))
  assert.equal(initial.projects.length, 1)
  assert.equal(initial.projects[0].repo, initialRepo)

  process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT = ''
  const fallback = JSON.parse(await mount(join(root, 'fallback-home'))({ action: 'list' }))
  assert.deepEqual(fallback.projects.map(project => project.repo), [configuredRepo])

  assert.throws(() => initialEngineeringProject({ repo: configuredRepo }, '{not json'), /DS_BOT_INITIAL_ENGINEERING_PROJECT must be JSON/)
  assert.deepEqual(initialEngineeringProject({ repo: configuredRepo }, ''), { repo: configuredRepo })
  assert.deepEqual(initialEngineeringProject({ repo: configuredRepo }, 'null'), { repo: configuredRepo })
  assert.deepEqual(initialEngineeringProject({ repo: configuredRepo }, '   '), { repo: configuredRepo })
})

test('delivered standalone Ticket merges via --no-ff only after explicit confirmation and cleans up its worktree', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-merge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'app.mjs'), 'export const v = 1\n')
  await writeFile(join(repoRaw, '.gitattributes'), 'docs/*.md text eol=lf\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  const repo = await realpath(repoRaw)
  const targetBranch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

  const tools = new Map()
  const runtime = {
    ctx: { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: {}, home, chatOwners: new Map([['main-chat', 'main'], ['worker', 'worker']]),
    isMain: id => id === 'main',
    botOf: () => ({ name: 'Main' }), cleanWorkDir: realpath, sessionsOfBot: () => ['main-chat'], approveFolder: async () => {},
    updateBot: async () => {},
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
  }
  install(runtime)

  const call = (name, args, id = 'main-chat') => tools.get(name).execute(args, { agent: { id }, signal: new AbortController().signal })
  await call('engineering_project', { action: 'register', repo })
  const worktrees = JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const checkout = await (await import('../src/host/engineering-worktree.js')).openCheckout(
    { repo, worktrees }, { repo, commit: baseCommit, standards: '', standardsFiles: [] }, 'feat-1-run-1',
  )
  await checkout.write('docs/notes.md', '# Feature\n')
  const { commit } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'feat-1')
  await mkdir(ticketDir, { recursive: true })
  await writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'feat-1', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit, branch: targetBranch },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', worktree: checkout.path, branch: checkout.branch, candidate: commit, verification: '$ npm test [status: ok]', checks: { commands: 1, failedCommands: 0 }, reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } } }],
  }))

  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'feat-1' }), /explicit confirmation/i)
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'feat-1', confirm: true, expectedCommit: commit }, 'worker'), /Main Bot/)
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)

  execFileSync('git', ['-C', repo, 'switch', '-qc', 'maintenance'])
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'feat-1', confirm: true, expectedCommit: commit }), /expected/)
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)
  execFileSync('git', ['-C', repo, 'switch', '-q', targetBranch])

  const merged = JSON.parse(await call('engineering_ticket', { action: 'merge', repo, id: 'feat-1', confirm: true, expectedCommit: commit }))
  assert.equal(merged.merge.branch, targetBranch)
  assert.equal(merged.merge.merged, commit)
  assert.equal(execFileSync('git', ['-C', repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit], { encoding: 'utf8' }).trim(), `${baseCommit} ${commit}`)
  assert.equal(await readFile(join(repo, 'docs/notes.md'), 'utf8'), '# Feature\n')
  assert.doesNotMatch(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }), /feat-1-run-1/)

  // Idempotent on repeat merge
  const again = JSON.parse(await call('engineering_ticket', { action: 'merge', repo, id: 'feat-1', confirm: true, expectedCommit: commit, targetBranch }))
  assert.equal(again.merge.mergeCommit, merged.merge.mergeCommit)

  // Non-delivered ticket rejected
  await writeFile(join(home, 'engineering', 'not-ready', 'state.json'), JSON.stringify({
    id: 'not-ready', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit },
    attempts: [{ number: 1, status: 'rework', stage: 'review' }],
  })).catch(async () => {
    await mkdir(join(home, 'engineering', 'not-ready'), { recursive: true })
    await writeFile(join(home, 'engineering', 'not-ready', 'state.json'), JSON.stringify({
      id: 'not-ready', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit },
      attempts: [{ number: 1, status: 'rework', stage: 'review' }],
    }))
  })
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'not-ready', confirm: true }), /delivered/i)
})

test('a delivered Ticket merges, cleans, and reports from its attempt base when the Ticket base is stale', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-attempt-base-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'app.mjs'), 'export const v = 1\n')
  await writeFile(join(repoRaw, '.gitattributes'), 'docs/*.md text eol=lf\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  const repo = await realpath(repoRaw)
  const targetBranch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  const attemptBase = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  execFileSync('git', ['-C', repo, 'switch', '-qc', 'abandoned'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '--allow-empty', '-qm', 'Abandoned'])
  const staleBase = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  execFileSync('git', ['-C', repo, 'switch', '-q', targetBranch])

  const tools = new Map()
  const runtime = {
    ctx: { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: {}, home, chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
    botOf: () => ({ name: 'Main' }), cleanWorkDir: realpath, sessionsOfBot: () => ['main-chat'], approveFolder: async () => {},
    updateBot: async () => {},
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
  }
  install(runtime)
  const call = (name, args, id = 'main-chat') => tools.get(name).execute(args, { agent: { id }, signal: new AbortController().signal })
  await call('engineering_project', { action: 'register', repo })
  const worktrees = JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees
  const checkout = await (await import('../src/host/engineering-worktree.js')).openCheckout(
    { repo, worktrees }, { repo, commit: attemptBase, standards: '', standardsFiles: [] }, 'feat-attempt-run-1',
  )
  await checkout.write('docs/attempt.md', '# Attempt base\n')
  const { commit } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'feat-attempt')
  await mkdir(ticketDir, { recursive: true })
  await writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'feat-attempt', owner: 'main', project: { repo, worktrees },
    base: { repo, commit: staleBase, branch: targetBranch }, spec: 'Spec', body: 'Ticket',
    attempts: [{
      number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', worktree: checkout.path,
      branch: checkout.branch, candidate: commit, verification: '$ npm test [status: ok]', checks: { commands: 1, failedCommands: 0 },
      base: { repo, commit: attemptBase, branch: targetBranch },
      reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } },
    }],
  }))

  const merged = JSON.parse(await call('engineering_ticket', { action: 'merge', repo, id: 'feat-attempt', confirm: true, expectedCommit: commit }))
  assert.equal(merged.base, attemptBase)
  assert.equal(merged.merge.merged, commit)
  assert.equal(execFileSync('git', ['-C', repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit], { encoding: 'utf8' }).trim(), `${attemptBase} ${commit}`)
  assert.equal(await readFile(join(repo, 'docs/attempt.md'), 'utf8'), '# Attempt base\n')
  assert.doesNotMatch(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }), /feat-attempt-run-1/)
})

test('delivery waits for the final SHA to match the reviewed candidate, then merges and replays safely', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-final-sha-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'app.mjs'), 'export const v = 1\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  const repo = await realpath(repoRaw)
  const targetBranch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

  const tools = new Map()
  const runtime = {
    ctx: { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: {}, home, chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
    botOf: () => ({ name: 'Main' }), cleanWorkDir: realpath, sessionsOfBot: () => ['main-chat'], approveFolder: async () => {},
    updateBot: async () => {},
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
  }
  install(runtime)
  const call = (name, args, id = 'main-chat') => tools.get(name).execute(args, { agent: { id }, signal: new AbortController().signal })
  await call('engineering_project', { action: 'register', repo })
  const worktrees = JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const checkout = await (await import('../src/host/engineering-worktree.js')).openCheckout(
    { repo, worktrees }, { repo, commit: baseCommit, standards: '', standardsFiles: [] }, 'final-sha-run-1',
  )
  await checkout.write('docs/gate.md', '# Gate\n')
  const { commit: reviewed } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'final-sha')
  await mkdir(ticketDir, { recursive: true })
  await writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'final-sha', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit, branch: targetBranch },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', worktree: checkout.path,
      branch: checkout.branch, candidate: reviewed, verification: '$ npm test [status: ok]',
      checks: { commands: 1, failedCommands: 0 },
      reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } } }],
  }))

  const ready = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'final-sha' }))
  assert.equal(ready.delivery.state, 'ready')
  assert.equal(ready.delivery.final, reviewed)
  assert.equal(ready.delivery.reviewed, reviewed)
  assert.deepEqual(ready.delivery.missing, [])

  // A commit lands on the Ticket branch after both axes passed. Its final SHA has
  // no verification or review of its own.
  await checkout.write('docs/follow-up.md', '# Follow-up\n')
  const { commit: moved } = await checkout.commit()
  assert.notEqual(moved, reviewed)

  const blocked = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'final-sha' }))
  assert.equal(blocked.delivery.state, 'blocked')
  assert.equal(blocked.delivery.final, moved)
  assert.equal(blocked.delivery.reviewed, reviewed)
  assert.deepEqual(blocked.delivery.missing, ['verification', 'standards', 'spec'])
  const overview = JSON.parse(await call('engineering_ticket', { action: 'overview' }))
  assert.deepEqual(overview.tickets[0].delivery, blocked.delivery, 'Chief sees the same drift as the status report')
  assert.match(blocked.delivery.reason, new RegExp(`final SHA ${moved}`))
  assert.match(blocked.delivery.reason, new RegExp(`reviewed candidate ${reviewed}`))

  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'final-sha', confirm: true, expectedCommit: reviewed }), error =>
    error.message.includes(`final SHA ${moved}`) && /project verification/.test(error.message)
      && /Standards review/.test(error.message) && /Spec review/.test(error.message))
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)

  // Back on the reviewed commit, the same recorded evidence names the final SHA again.
  execFileSync('git', ['-C', checkout.path, 'reset', '--hard', reviewed])
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'status', id: 'final-sha' })).delivery.state, 'ready')

  const merged = JSON.parse(await call('engineering_ticket', { action: 'merge', repo, id: 'final-sha', confirm: true, expectedCommit: reviewed }))
  assert.equal(merged.merge.merged, reviewed)
  assert.equal(merged.delivery.state, 'merged')
  assert.equal(merged.attempt, 1)
  assert.equal(merged.candidate, reviewed)
  assert.equal(merged.history.length, 1)
  assert.equal(execFileSync('git', ['-C', repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit], { encoding: 'utf8' }).trim(), `${baseCommit} ${reviewed}`)

  const countCommits = () => Number(execFileSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }))
  const count = countCommits()
  // The merged record belongs to the merge, not to a branch that moved later.
  execFileSync('git', ['-C', repo, 'update-ref', `refs/heads/${checkout.branch}`, moved])
  const afterMove = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'final-sha' }))
  assert.equal(afterMove.delivery.state, 'merged')
  assert.equal(afterMove.delivery.final, reviewed)
  assert.equal(afterMove.delivery.reviewed, reviewed)
  const replay = JSON.parse(await call('engineering_ticket', { action: 'merge', repo, id: 'final-sha', confirm: true, expectedCommit: reviewed }))
  assert.equal(replay.merge.mergeCommit, merged.merge.mergeCommit)
  assert.equal(replay.delivery.state, 'merged')
  assert.equal(replay.delivery.final, reviewed)
  assert.equal(countCommits(), count)

  const retro = JSON.parse(await call('engineering_ticket', {
    action: 'retro', id: 'final-sha', text: '# Retro\n\nKeep the reviewed SHA as the delivery target.',
  }))
  assert.equal(retro.retro, true)
  assert.equal(retro.merge.mergeCommit, merged.merge.mergeCommit)
})

test('delivery names the missing verification or review axis for the final candidate', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-delivery-evidence-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'app.mjs'), 'export const v = 1\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  const repo = await realpath(repoRaw)
  const targetBranch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

  const tools = new Map()
  install({
    ctx: { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: {}, home, chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
    botOf: () => ({ name: 'Main' }), cleanWorkDir: realpath, sessionsOfBot: () => ['main-chat'], approveFolder: async () => {},
    updateBot: async () => {}, load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
  })
  const call = (name, args) => tools.get(name).execute(args, { agent: { id: 'main-chat' }, signal: new AbortController().signal })
  await call('engineering_project', { action: 'register', repo })
  const worktrees = JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees
  const base = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const checkout = await (await import('../src/host/engineering-worktree.js')).openCheckout(
    { repo, worktrees }, { repo, commit: base, standards: '', standardsFiles: [] }, 'evidence-run-1',
  )
  await checkout.write('docs/evidence.md', '# Evidence\n')
  const { commit: candidate } = await checkout.commit()
  const ticketDir = join(home, 'engineering', 'evidence')
  await mkdir(ticketDir, { recursive: true })
  const pass = { verdict: 'pass', findings: [] }
  const put = attempt => writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'evidence', owner: 'main', project: { repo, worktrees }, base: { repo, commit: base, branch: targetBranch },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', worktree: checkout.path,
      branch: checkout.branch, candidate, ...attempt }],
  }))

  await put({ verification: 'No shell verification commands were executed in the Implementer session.', checks: { commands: 0, failedCommands: 0 },
    reviews: { standards: pass, spec: pass } })
  const noVerification = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.equal(noVerification.delivery.state, 'blocked')
  assert.deepEqual(noVerification.delivery.missing, ['verification'])
  assert.equal(noVerification.delivery.axes.standards, 'pass')
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'evidence', confirm: true, expectedCommit: candidate }),
    /final SHA .* missing project verification/)

  await put({ verification: '$ npm test [status: ok]\n$ npm run build [status: unknown]',
    checks: { commands: 2, failedCommands: 0, unknownCommands: 1 },
    reviews: { standards: pass, spec: pass } })
  const unfinished = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.deepEqual(unfinished.delivery.missing, ['verification'])
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'evidence', confirm: true, expectedCommit: candidate }),
    /missing project verification/)

  await put({ verification: '$ npm test [status: ok]\n$ npm test -- suite [status: failed (exit 1)]',
    checks: { commands: 2, failedCommands: 1 },
    reviews: { standards: pass, spec: pass } })
  const tdd = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.equal(tdd.delivery.state, 'ready')
  assert.equal(tdd.delivery.verification, 'recorded')
  assert.deepEqual(tdd.delivery.missing, [])

  await put({ verification: '$ npm test [status: failed (exit 1)]', checks: { commands: 1, failedCommands: 1 },
    reviews: { standards: pass, spec: pass } })
  const allFailed = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.deepEqual(allFailed.delivery.missing, ['verification'])

  await put({ verification: '$ npm test [status: ok]', checks: { commands: 1, failedCommands: 0 },
    reviews: { standards: pass } })
  const singleAxis = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.equal(singleAxis.delivery.state, 'blocked')
  assert.deepEqual(singleAxis.delivery.missing, ['spec'])
  assert.equal(singleAxis.delivery.verification, 'recorded')
  await assert.rejects(call('engineering_ticket', { action: 'merge', repo, id: 'evidence', confirm: true, expectedCommit: candidate }), error =>
    /Spec review/.test(error.message) && !/Standards review/.test(error.message))

  await put({ verification: '$ npm test [status: ok]', checks: { commands: 1, failedCommands: 0 },
    reviews: { standards: pass, spec: { verdict: 'rework', findings: ['docs/evidence.md:1 misses the approved scope.'] } } })
  const reworkAxis = JSON.parse(await call('engineering_ticket', { action: 'status', id: 'evidence' }))
  assert.equal(reworkAxis.delivery.axes.spec, 'rework')
  assert.deepEqual(reworkAxis.delivery.missing, ['spec'])
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), base)
})

test('a persisted merge stays the delivery record when its evidence metadata is incomplete', async t => {
  const { open, put } = await storedTicket(t, 'delivered')
  const candidate = 'a'.repeat(40)
  const mergeCommit = 'b'.repeat(40)
  await put({ id: 'case', merge: { branch: 'main', merged: candidate, mergeCommit, alreadyMerged: false, mergedAt: 1 },
    attempts: [{ number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', candidate }] })
  const receipt = JSON.parse(await open().call('status'))
  assert.equal(receipt.delivery.state, 'merged')
  assert.equal(receipt.delivery.final, candidate)
  assert.equal(receipt.merge.mergeCommit, mergeCommit)
  assert.deepEqual(receipt.delivery.missing, ['verification', 'standards', 'spec'])
})

test('each review must give a structured, unambiguous verdict', () => {
  assert.deepEqual(reviewResult('{"verdict":"pass","findings":[]}'), { verdict: 'pass', findings: [] })
  assert.deepEqual(reviewResult('{"verdict":"rework","findings":["index.js:7 uses let without reassignment"]}'), {
    verdict: 'rework', findings: ['index.js:7 uses let without reassignment'],
  })
  const advice = { verdict: 'pass', findings: [], suggestions: ['index.js:4 possible duplication'] }
  assert.deepEqual(reviewResult(JSON.stringify(advice)), advice)
  assert.deepEqual(reviewResult(JSON.stringify({ ...advice, suggestions: ['', ...advice.suggestions] })), advice)
  assert.deepEqual(reviewResult(JSON.stringify({ ...advice, suggestions: null })), { verdict: 'pass', findings: [] })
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
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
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
    session: { id: 'sess', header: { cwd: '/ticket' }, append() {} },
    ctx: { tools: {
      restrict() { return () => {} },
      guard(handler) { guard = handler; return () => { guard = undefined } },
      register() { return () => {} },
    } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
  await assert.rejects(run({ title: 'Case', cwd: '/ticket', route: {}, prompt: 'Perform the case',
    tools: [{ name: 'ticket_file' }], record: async id => { recorded = id },
    signal: new AbortController().signal, budgetMs: 1 }), /archive failed/)
  assert.equal(cancelled, recorded)
  assert.match(guard?.({ name: 'ticket_file' }) ?? '', /unavailable/)
  assert.match(guard?.({ name: 'bash' }) ?? '', /unavailable/)
})

test('implement and review sessions apply role sandboxes, approval never, tool guards, and trace verification', async () => {
  const registeredTools = new Set(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'job_output', 'job_kill', 'job_list', 'skill', 'subagent', 'message_bot'])
  const listeners = new Map()
  const knobs = {}
  const restrictions = []
  let guard
  const liveChecks = []
  let activeRole = 'implement'
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: knobs.mode ?? 'read-only' }) }
      if (name === 'approval') return { overrideOf: () => knobs.approval, config: { policy: 'ask' } }
    },
    tools: {
      get(name) { return registeredTools.has(name) ? { name } : undefined },
      guard() {},
    },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        if (activeRole === 'implement') {
          liveChecks.push({
            implSkill: guard({ name: 'skill', arguments: { name: 'implement' } }),
            subagent: guard({ name: 'subagent' }),
          })
        } else if (activeRole === 'verify') {
          liveChecks.push({
            write: guard({ name: 'write' }),
            bash: guard({ name: 'bash' }),
            subagent: guard({ name: 'subagent' }),
          })
        } else {
          liveChecks.push({
            bash: guard({ name: 'bash' }),
            supportingSkill: guard({ name: 'skill', arguments: { name: 'codebase-design' } }),
            reviewSkill: guard({ name: 'skill', arguments: { name: 'code-review' } }),
          })
        }
        const emit = listeners.get('session/event')
        emit?.({ id: sessionId }, { type: 'tool/call', data: { callId: 'c1', name: 'skill', arguments: '{"name":"tdd"}' } })
        emit?.({ id: sessionId }, { type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: '<skill_content name="tdd">red green</skill_content>' } } })
        emit?.({ id: sessionId }, { type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"command":"npm test"}' } })
        emit?.({ id: sessionId }, { type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: '2 passed\n[exit code: 0]', isError: false } } })
        emit?.({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: 'Done' }] } } } }] } }
      },
    },
    sessions: { async flush() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() {} },
  }
  const agent = {
    session: {
      id: 'sess', header: { cwd: '/ticket' },
      append(type, data) {
        if (type === 'sandbox/mode') knobs.mode = data.mode
        if (type === 'approval/policy') knobs.approval = data.policy
      },
    },
    ctx: { tools: {
      restrict(options) { restrictions.push(options); return () => {} },
      guard(handler) { guard = handler; return () => {} },
      register() { return () => {} },
    } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })

  let recorded
  const impl = await run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement', prompt: 'Go',
    record: async id => { recorded = id }, signal: new AbortController().signal })
  assert.equal(knobs.mode, 'workspace-write')
  assert.equal(knobs.approval, 'never')
  assert.ok(restrictions.at(-1).allow.includes('bash') && restrictions.at(-1).allow.includes('write'))
  assert.ok(!restrictions.at(-1).allow.includes('subagent') && !restrictions.at(-1).allow.includes('message_bot'))
  assert.equal(liveChecks[0].implSkill, undefined)
  assert.match(liveChecks[0].subagent ?? '', /unavailable/)
  assert.equal(impl.text, 'Done')
  assert.deepEqual(impl.skills, [{ name: 'tdd', result: 'loaded', session: recorded }])
  assert.equal(impl.commands.length, 1)
  assert.match(impl.verification, /npm test/)
  assert.match(impl.verification, /2 passed/)

  activeRole = 'review'
  await run({ title: 'Rev', cwd: '/ticket', route: {}, role: 'review', prompt: 'Review',
    record: async () => {}, signal: new AbortController().signal })
  assert.equal(knobs.mode, 'read-only')
  assert.equal(knobs.approval, 'never')
  assert.deepEqual(restrictions.at(-1).allow.slice().sort(), ['glob', 'grep', 'read', 'skill'])
  assert.equal(liveChecks[1].reviewSkill, undefined)
  assert.match(liveChecks[1].bash ?? '', /unavailable/)
  assert.equal(liveChecks[1].supportingSkill, undefined)

  activeRole = 'verify'
  await run({ title: 'Verify', cwd: '/ticket', route: {}, role: 'verify', prompt: 'Verify',
    record: async () => {}, signal: new AbortController().signal })
  assert.equal(knobs.mode, 'workspace-write')
  assert.equal(knobs.approval, 'never')
  assert.deepEqual(restrictions.at(-1).allow.slice().sort(),
    ['bash', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'read', 'skill'].sort())
  assert.match(liveChecks[2].write ?? '', /unavailable/)
  assert.equal(liveChecks[2].bash, undefined)
  assert.match(liveChecks[2].subagent ?? '', /unavailable/)
})

test('only a confirmed Skill body result is recorded as a loaded Skill', async () => {
  const listeners = new Map()
  let sessionId
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return ['read', 'bash', 'skill'].includes(name) ? { name } : undefined }, guard() {} },
    sessionController: {
      async create({ sessionId: id }) { sessionId = id; return { sessionId: id } },
      async prompt({ sessionId: id }) {
        const emit = data => listeners.get('session/event')?.({ id }, data)
        const call = (callId, name, args) => emit({ type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } })
        const result = (callId, content, extra = {}) => emit({ type: 'tool/result', data: { callId, message: { toolCallId: callId, content, ...extra } } })
        call('s1', 'skill', { name: 'tdd' })
        result('s1', [{ type: 'text', text: '<skill_content name="tdd">\n<skill_instructions>red green</skill_instructions>\n</skill_content>' }])
        call('s2', 'skill', { name: 'code-review' })
        result('s2', 'skill "code-review" is unknown or no longer available', { isError: true })
        call('s3', 'skill', { name: 'grilling' })
        result('s3', 'skill "grilling" is not available for model invocation', { isError: true })
        call('s4', 'skill', { name: 'implement' })
        result('s4', 'skill "implement" is unknown or no longer available', { isError: true })
        call('s5', 'skill', { name: 'implement' })
        result('s5', '<skill_content name="implement">\n<skill_instructions>ship it</skill_instructions>\n</skill_content>')
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: 'Done' }] } } } }] } }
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
  const impl = await run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement',
    prompt: 'Follow the tdd and implement Skills.', record: async () => {}, signal: new AbortController().signal })
  assert.deepEqual(impl.skills, [
    { name: 'tdd', result: 'loaded', session: sessionId },
    { name: 'code-review', result: 'failed', session: sessionId },
    { name: 'grilling', result: 'failed', session: sessionId },
    { name: 'implement', result: 'failed', session: sessionId },
    { name: 'implement', result: 'loaded', session: sessionId },
  ])
  assert.match(impl.verification, /^Loaded Skill bodies: tdd, implement$/m)
  assert.doesNotMatch(impl.verification, /Loaded Skill bodies:.*(?:code-review|grilling)/)
  assert.match(impl.verification, /^Skill calls without a loaded body: code-review, grilling$/m)
})

test('role instructions alone do not record a loaded Skill', async () => {
  const listeners = new Map()
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return ['read', 'glob', 'grep', 'skill'].includes(name) ? { name } : undefined }, guard() {} },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        listeners.get('session/event')?.({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: 'Reviewed from the diff.' }] } } } }] } }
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
  const review = await run({ title: 'Standards', cwd: '/ticket', route: {}, role: 'review',
    prompt: 'You are one of the independent review sessions described by Matt code-review.', record: async () => {},
    signal: new AbortController().signal })
  assert.deepEqual(review.skills, [])
  assert.doesNotMatch(review.verification, /Loaded Skill bodies|Skill calls without a loaded body/)
  assert.match(review.verification, /^No Skill load was recorded in this run\.$/m)
})

test('reviewPair records an axis Skill load even when the other axis fails', async () => {
  const recorded = {}
  const seen = (role, entry) => (recorded[role] ??= []).push(entry)
  await assert.rejects(reviewPair(async options => {
    if (options.title.includes('standards')) {
      options.onSkill({ name: 'code-review', result: 'loaded', session: 'session-standards' })
      throw new Error('The standards reviewer Session failed.')
    }
    options.onSkill({ name: 'code-review', result: 'loaded', session: 'session-spec' })
    return { text: '{"verdict":"pass","findings":[]}',
      skills: [{ name: 'code-review', result: 'loaded', session: 'session-spec' }] }
  }, {
    title: 'doc-ticket', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '' }, commit: 'cand456', diff: 'diff --git a/a b/a',
    scope: 'Approved Spec', record: async () => {}, store: async () => {}, onSkill: seen,
  }), /standards reviewer Session failed/)
  assert.deepEqual(recorded, {
    standards: [{ name: 'code-review', result: 'loaded', session: 'session-standards' }],
    spec: [{ name: 'code-review', result: 'loaded', session: 'session-spec' }],
  })
})

test('the Ticket receipt lists each Skill load with its role, source Session, and result', async t => {
  const { open, put } = await storedTicket(t, 'rework')
  const attempt = {
    number: 1, runId: 'run-1', status: 'rework', stage: 'review',
    sessions: { implementer: 'session-impl', standards: 'session-standards', spec: 'session-spec' },
    skills: [
      { role: 'implementer', name: 'tdd', session: 'session-impl', result: 'loaded' },
      { role: 'standards', name: 'code-review', session: 'session-standards', result: 'failed' },
    ],
  }
  await put({ id: 'case', attempts: [attempt] })
  const receipt = JSON.parse(await open({ readOnly: true }).call('status'))
  assert.deepEqual(receipt.sessions, attempt.sessions)
  assert.deepEqual(receipt.skills, attempt.skills)
})

test('verification evidence records subprocess exits, tool failures, and still-running commands', async () => {
  const listeners = new Map()
  let promptCount = 0
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return ['bash'].includes(name) ? { name } : undefined }, guard() {} },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        promptCount += 1
        const emit = data => listeners.get('session/event')?.({ id: sessionId }, data)
        const call = (callId, command) => emit({ type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
        const result = (callId, content, extra = {}) => emit({
          type: 'tool/result',
          data: { callId, message: { toolCallId: callId, content, ...extra } },
        })
        call('c1', 'npm test')
        result('c1', 'ok 1\n[exit code: 0]')
        call('c2', 'npm test -- broken')
        result('c2', 'AssertionError [ERR_ASSERTION]\nfail 1\n[exit code: 1]')
        call('c3', 'missing-tool')
        result('c3', 'spawn missing-tool ENOENT', { isError: true })
        call('c4', 'npm run build')
        result('c4', 'building...\n[still running after 120000ms; moved to background job job-1]')
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: 'Done' }] } } } }] } }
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
  const impl = await run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement', prompt: 'Go',
    record: async () => {}, signal: new AbortController().signal })
  assert.equal(promptCount, 1)
  assert.deepEqual(impl.commands.map(entry => [entry.command, entry.status, entry.exitCode]), [
    ['npm test', 'ok', 0],
    ['npm test -- broken', 'failed', 1],
    ['missing-tool', 'error', undefined],
    ['npm run build', 'unknown', undefined],
  ])
  assert.match(impl.verification, /\$ npm test \[status: ok\]/)
  assert.match(impl.verification, /\$ npm test -- broken \[status: failed \(exit 1\)\]/)
  assert.match(impl.verification, /\$ missing-tool \[status: error\]/)
  assert.match(impl.verification, /\$ npm run build \[status: unknown \(background job job-1\)\]/)

  const prompts = []
  await reviewPair(async options => {
    prompts.push(options.prompt)
    return '{"verdict":"pass","findings":[]}'
  }, {
    title: 'doc-ticket', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '' }, commit: 'cand456', diff: 'diff --git a/a b/a',
    verification: impl.verification, scope: 'Approved Spec', record: async () => {}, store: async () => {},
  })
  assert.equal(prompts.length, 2)
  for (const prompt of prompts) {
    assert.match(prompt, /Candidate cand456/)
    assert.match(prompt, /\[status: failed \(exit 1\)\]/)
    assert.match(prompt, /\[status: unknown \(background job job-1\)\]/)
  }
})

test('a task Session stops before its first prompt when the policy services are missing or ineffective', async () => {
  function open({ services, append }) {
    const listeners = new Map()
    let promptCount = 0
    let recorded
    let guard
    const session = {
      id: 'sess',
      header: { cwd: '/ticket' },
      append(type, data) {
        if (append) append(type, data)
      },
    }
    const ctx = {
      on(event, fn) {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
      get(name) { return services(name) },
      tools: {
        get(name) { return ['bash'].includes(name) ? { name } : undefined },
        guard(handler) { guard = handler },
      },
      sessionController: {
        async create({ sessionId }) { return { sessionId } },
        async prompt() { promptCount += 1 },
        async wait() { return { reason: 'idle', output: { records: [] } } },
      },
      sessionTitle: { async rename() {} },
      workspaceRegistry: { async archiveSession() {} },
    }
    const agent = {
      session,
      ctx: { tools: { restrict() { return () => {} }, guard() { return () => {} }, register() { return () => {} } } },
    }
    const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
    return {
      run: () => run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement', prompt: 'Go',
        record: async id => { recorded = id }, signal: new AbortController().signal }),
      guard: () => guard?.({ agent: { id: recorded }, name: 'bash' }),
      promptCount: () => promptCount,
    }
  }

  const missing = open({ services: () => undefined })
  await assert.rejects(missing.run(), /sandbox and approval policy services/)
  assert.equal(missing.promptCount(), 0)
  assert.match(missing.guard() ?? '', /unavailable/)

  const ineffective = open({
    services(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      if (name === 'approval') return { overrideOf: () => undefined, config: { policy: 'ask' } }
    },
  })
  await assert.rejects(ineffective.run(), /did not apply the workspace-write sandbox/)
  assert.equal(ineffective.promptCount(), 0)
  assert.match(ineffective.guard() ?? '', /unavailable/)

  const failedToSet = open({
    services(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    append(type) {
      if (type === 'sandbox/mode') throw new Error('sandbox switching is unavailable')
    },
  })
  await assert.rejects(failedToSet.run(), /sandbox switching is unavailable/)
  assert.equal(failedToSet.promptCount(), 0)
  assert.match(failedToSet.guard() ?? '', /unavailable/)
})

test('reviewPair includes baseline code smells even without repo standards and passes verification evidence', async () => {
  const calls = []
  const stored = {}
  await reviewPair(async options => {
    calls.push(options)
    return '{"verdict":"pass","findings":[]}'
  }, {
    title: 'doc-ticket', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '', standardsFiles: [] }, commit: 'cand456',
    diff: 'diff --git a/docs/a.md b/docs/a.md', verification: '$ npm test\nok',
    scope: 'Approved Spec', record: async () => {}, store: async (role, text) => { stored[role] = text },
  })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.role === 'review' && call.cwd === '/worktree'))
  const standardsCall = calls.find(call => call.title.includes('standards'))
  const specCall = calls.find(call => call.title.includes('spec'))
  assert.match(standardsCall.prompt, /Mysterious Name/)
  assert.match(standardsCall.prompt, /No repository standards file/)
  assert.match(standardsCall.prompt, /judgement.*suggestions/i)
  assert.match(specCall.prompt, /suggestions/)
  assert.match(standardsCall.prompt, /\$ npm test/)
  assert.match(specCall.prompt, /Approved Spec/)
  assert.match(specCall.prompt, /\$ npm test/)
})

// A review axis runs as a real Bot task Session, so the Bot's own history must bind the
// work it really did: the Ticket or batch, the attempt, the axis, and the same Session
// the attempt recorded. A nameless 'review' task with no id or attempt is the bug.
function reviewRunner() {
  const listeners = new Map()
  let created = 0
  const taskOwners = new Map()
  const ctx = {
    on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event) },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
    },
    tools: { get(name) { return ['read', 'glob', 'grep', 'skill'].includes(name) ? { name } : undefined }, guard() {} },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        listeners.get('session/event')?.({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: '{"verdict":"pass","findings":[]}' }] } } } }] } }
      },
    },
    sessions: { async flush() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() {} },
  }
  const rt = {
    ctx,
    createSession: async () => `session-review-${++created}`,
    selectSessionModel: async () => {},
    resolveAgent: async sessionId => ({
      session: { id: sessionId, header: { cwd: '/worktree' }, append() {} },
      ctx: { tools: { restrict() { return () => {} }, guard() { return () => {} }, register() { return () => {} } } },
    }),
    desiredModel: async () => 'p/m',
    desiredEffort: async () => undefined,
    taskOwners,
    taskOf: id => taskOwners.get(id),
    save: async () => {},
    warn: () => {},
  }
  return { runSession: sessionRunner(rt), taskOwners }
}

test('reviewPair binds each axis Bot task to the real Ticket attempt and the recorded Session', async () => {
  const { runSession, taskOwners } = reviewRunner()
  const bots = {
    standards: { id: 'bot-standards', name: 'Standards', role: 'Standards', tasks: [] },
    spec: { id: 'bot-spec', name: 'Spec', role: 'Spec', tasks: [] },
  }
  const recorded = {}
  await reviewPair(runSession, {
    title: 'doc-ticket', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '' }, commit: 'cand456', diff: 'diff', verification: '$ npm test\nok',
    scope: 'Approved Spec', record: (role, id) => { recorded[role] = id }, store: async () => {},
    botFor: role => bots[role],
    taskFor: role => ({ kind: 'ticket', id: 'doc-ticket', attempt: 2, role }),
  })
  for (const role of ['standards', 'spec']) {
    const [task] = bots[role].tasks
    assert.equal(task.kind, 'ticket')
    assert.equal(task.id, 'doc-ticket')
    assert.equal(task.attempt, 2)
    assert.equal(task.role, role)
    assert.equal(task.sessionId, recorded[role], 'the Bot history Session is the one the attempt recorded')
    assert.equal(taskOwners.get(task.sessionId).task, task)
  }
  assert.notEqual(recorded.standards, recorded.spec, 'each axis keeps its own read-only Session')
})

test('reviewPair binds a batch final review to the batch and axis without inventing an attempt number', async () => {
  const { runSession } = reviewRunner()
  const bots = {
    standards: { id: 'bot-standards', name: 'Standards', role: 'Standards', tasks: [] },
    spec: { id: 'bot-spec', name: 'Spec', role: 'Spec', tasks: [] },
  }
  const recorded = {}
  await reviewPair(runSession, {
    title: 'spec-batch', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '' }, commit: 'integrated456', diff: 'diff', verification: '$ npm test\nok',
    scope: 'Approved Spec', record: (role, id) => { recorded[role] = id }, store: async () => {},
    botFor: role => bots[role],
    taskFor: role => ({ kind: 'batch', id: 'spec-batch', role }),
  })
  for (const role of ['standards', 'spec']) {
    const [task] = bots[role].tasks
    assert.equal(task.kind, 'batch')
    assert.equal(task.id, 'spec-batch')
    assert.equal(task.role, role)
    assert.equal(task.attempt, undefined, 'a batch round has no trustworthy attempt number')
    assert.equal(task.sessionId, recorded[role])
  }
})
