import assert from 'node:assert/strict'
import test from 'node:test'
import { install } from '../src/host/engineering.js'
import { reviewResult, sessionRunner } from '../src/host/engineering-sessions.js'

test('engineering intake is opt-in and available only in a Main Bot own chat', async () => {
  const registrations = new Map()
  const ctx = {
    tools: {
      register(definition, options) { registrations.set(definition.name, { definition, options }); return () => {} },
      guard() {},
    },
    on() {},
    effect(installEffect) { installEffect() },
  }
  const runtime = {
    ctx, config: {}, home: '/unused', load: async () => {},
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
  const ctx = {
    on() { return () => {} },
    tools: { get() {} },
    sessionController: {
      async create() { return { sessionId: 'task' } },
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
    tools: [{ name: 'ticket_file' }], record: async () => {}, signal: new AbortController().signal }), /archive failed/)
  assert.equal(cancelled, 'task')
  assert.match(guard?.({ name: 'ticket_file' }) ?? '', /unavailable/)
  assert.match(guard?.({ name: 'bash' }) ?? '', /unavailable/)
})
