// Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

let rt

// #280: a switch that fails while the plugin is being unloaded must not lose the input
// it carried — a turn's claimed messages and whatever the old part held. The old
// part's durable inbox keeps them (the fake persists it across starts), a switch is
// marked in state.switching until its input is handed on, a retry does not double,
// and the restart pass hands marked input on or wakes the part that kept it.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

// The error every ctx service lookup gives once the plugin's fiber is disposed.
const INACTIVE = 'cannot get required service "sessions" in inactive context'

// `fail.create`/`fail.resolve`/`fail.flush`: true fails with the inactive-context
// error; an Error value fails with it, so an ordinary error is testable too.
async function start({ fail = {}, services = {}, home: reuse, state: seed = TEAM } = {}) {
  const root = reuse === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-switch-')))
    : join(reuse, '..', '..')
  const home = reuse ?? join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  if (reuse === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  // The real inbox is durable; the fake keeps it in a file so a "restart" sees it.
  const inboxPath = join(home, 'fake-inbox.json')
  const inboxSeed = () => {
    try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} }
  }
  const saved = inboxSeed()
  const persist = (agents) => {
    const all = { ...saved }
    for (const [id, agent] of agents) all[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    writeFileSync(inboxPath, JSON.stringify(all))
  }

  const ctx = fakeContext({ services })
  const warnings = []
  const infos = []
  ctx.logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    info: (...args) => infos.push(args.map(String).join(' ')),
  }
  const errorOf = value => (value instanceof Error ? value : new Error(INACTIVE))
  let flushes = 0
  const created = []
  const resolved = []
  const archived = []
  const cwds = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const nextStep = [...saved[sessionId]?.nextStep ?? []]
      const nextTurn = [...saved[sessionId]?.nextTurn ?? []]
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: cwds.get(sessionId) ?? team }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {} } },
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        send(message, target, wakeup) {
          ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
          calls.push(['send', message, target, wakeup])
          persist(agents)
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          prepend(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message); persist(agents) },
          append(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).push(message); persist(agents) },
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) { list.splice(at, 1); persist(agents); return true }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      list: () => [{ id: 'w1', path: team }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    },
    sessionController: {
      create: async (options) => {
        if (fail.create) throw errorOf(fail.create)
        const sessionId = `s${created.length + 1}`
        created.push(options)
        cwds.set(sessionId, options.cwd ?? team)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        if (fail.resolve?.has(sessionId)) throw errorOf(fail.resolve)
        resolved.push(sessionId)
        return { agent: agentOf(sessionId) }
      },
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      // A number fails that call; true fails them all, so a test can break the flush
      // of the handed-on input without breaking the fresh part's own write before it.
      flush: async () => {
        flushes += 1
        if (fail.flush === true || fail.flush instanceof Error || fail.flush === flushes) throw errorOf(fail.flush)
      },
    },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })
  const preStep = (sessionId, messages = [], step = 1) => ctx.listeners.get('agent/pre-step').at(-1)(
    { agent: agentOf(sessionId), messages, step, signal: AbortSignal.timeout(60_000) }, async () => 'next')
  // A Session event as DSH emits it, on the Session the test's Agent holds.
  let seq = 0
  const emit = (sessionId, type, data) => {
    const session = agentOf(sessionId).session
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, { type, seq: ++seq, data })
    }
  }
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { ctx, rt, root, home, team, project, created, resolved, archived, agentOf, call, tool, preStep, emit, state, warnings, infos, fail, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await settle()
  }
}

const text = message => message.content.map(block => block.text ?? '').join('\n')
const inboxTexts = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(text)
const PAUSE = 'DS Bot paused your turn for a context check. Go on with it now from where you stopped.'
const said = (id, body, exchangeId) => ({ id, role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'user', ...(exchangeId ? { exchangeId } : {}) } })
// A folder outside the team workspace asks for approval once; then the move is allowed.
const services = {
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  approval: { request: async () => 'allowed-once' },
}

// Writer's own chat gets a working folder while it is mid-turn; its next step starts
// the switch and carries that step's input along.
const moveWriter = async (host, input, step = 2) => {
  host.agentOf('b').status = 'running'
  assert.equal((await host.tool('update_bot', { work_dir: host.project }, 'b')).includes('From your next step on'), true)
  assert.deepEqual(await host.preStep('b', input, step), step === 1 ? { kind: 'enter', messages: [] } : { kind: 'reject' })
}

// The real driver can claim a message immediately on followup, before a pending
// write has succeeded or failed. A call recorder alone cannot catch a double send.
for (const [where, failure] of [['old inbox', 1], ['fresh handoff', 2], ['persistent', new Error('disk full')]]) {
  test(`a ${where} write failure resumes the original turn once, ahead of the next request`, async t => {
    const host = await start({ services, fail: { flush: failure } })
    t.after(host.stop)
    const root = new Context()
    t.after(() => root.fiber.dispose())
    await mountAgentLoopTestDependencies(root)
    class Adapter extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
      async *stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    root.llm.registerAdapter(['offline'], new Adapter())
    await mountAgentLoopTestHarness(root)
    const driver = await root.agentLoop.create(SessionId('b'), { provider: 'offline', model: 'test' })
    const b = host.agentOf('b')
    b.inbox = driver.inbox
    for (const op of ['send', 'followup', 'inject', 'runMaintenance', 'whenIdle']) b[op] = driver[op].bind(driver)
    root.on('agent/pre-step', async (payload, next) => {
      const result = await host.preStep('b', payload.messages, payload.step)
      return result === 'next' ? next() : result
    }, { prepend: true })
    b.status = 'running'
    await host.tool('update_bot', { work_dir: host.project }, 'b')
    for (const rpcId of ['first', 'second']) {
      driver.followup(createUserMessage({ content: [{ type: 'text', text: rpcId }], source: { kind: 'user', rpcId } }))
    }
    const requests = () => driver.session.deriveMessages().filter(m => m.role === 'user').map(m => m.source?.rpcId)
    await until(() => host.archived.length > 0 && requests().length >= 2)
    await driver.whenIdle()
    assert.equal(host.rt.chatOf('b'), 'b')
    assert.deepEqual(requests(), ['first', 'second'])
    assert.deepEqual(inboxTexts(b), [])
  })
}

for (const cut of ['publication', 'forwarding', 'claiming', 'a card answer']) {
  test(`a restart after ${cut} keeps the claimed input once and ahead of the second message`, async t => {
    const host = await start({ services })
    t.after(host.stop)
    const before = host.agentOf('b')
    before.inbox.append('next-turn', said('second', 'second', 'e2'))
    const copy = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-restart-')))
    const home = join(copy, 'dsh', 'bot')
    mkdirSync(home, { recursive: true })
    t.after(() => rmSync(copy, { recursive: true, force: true }))
    let snapshot = false
    const capture = () => {
      if (snapshot || host.state().bots.b.sessionId !== 's1') return
      for (const file of ['state.json', 'fake-inbox.json']) writeFileSync(join(home, file), readFileSync(join(host.home, file)))
      snapshot = true
    }
    if (cut === 'publication') {
      const save = host.rt.save
      host.rt.save = async options => {
        await save(options)
        capture()
      }
    } else {
      const fresh = host.agentOf('s1')
      fresh.followup = message => fresh.inbox.append('next-turn', message)
      const flush = host.ctx.sessions.flush
      host.ctx.sessions.flush = async session => {
        await flush(session)
        if (session.id === 's1') capture()
      }
    }
    let first
    if (cut === 'a card answer') {
      host.rt.state.questions.b = { id: 'q1', callId: 'pick-1', question: 'Continue?', options: [{ label: 'yes' }] }
      const reply = await host.call('answer-question', { sessionId: 'b', questionId: 'q1', answer: { selected: ['yes'] } })
      assert.equal(reply.ok, true)
      first = before.calls.find(([kind]) => kind === 'followup')[1]
      assert.equal(first.source.callId, 'pick-1')
      assert.equal(first.source.rpcId, undefined)
    } else {
      first = said('first', 'first')
      first.source.rpcId = 'first'
    }
    await moveWriter(host, [first], 1)
    await until(() => snapshot && host.archived.length > 0)
    const restarted = await start({ services, home })
    t.after(() => restarted.stop({ keep: true }))
    const fresh = restarted.agentOf('s1')
    const history = cut === 'claiming' ? fresh.inbox.nextTurn.slice() : []
    if (cut === 'claiming') {
      for (const message of history) fresh.inbox.remove(message.id)
      fresh.session.deriveMessages = () => history
    }
    await restarted.rt.heldBack()
    const inputs = [...history, ...fresh.inbox.nextTurn, ...fresh.calls.map(([, message]) => message)]
    assert.equal(inputs.filter(m => m.source?.handoff).length, 1)
    assert.deepEqual(inputs.filter(m => !m.source?.handoff).map(text), [text(first), 'second'])
    assert.equal(restarted.rt.chatOf('b'), 's1')
  })
}

test('a failed team write never exposes a temporary target to Web input or permission changes', async t => {
  const state = structuredClone(TEAM)
  state.bots.b.permission = 'workspace-write'
  const modes = new Map([['b', 'workspace-write']])
  const permissionPresets = {
    catalog: () => ({ defaultPreset: 'read-only', options: [] }),
    resolve: name => ({ value: name }),
    set: (session, name) => modes.set(session.id, name),
  }
  const host = await start({ services: { ...services, permissionPresets }, state })
  t.after(host.stop)
  let target
  host.ctx.sessionController.prompt = async ({ sessionId, requestId, content }) => {
    target = sessionId
    host.agentOf(sessionId).inbox.append('next-turn', createUserMessage({ content, source: { kind: 'user', rpcId: requestId } }))
  }
  const write = fsp.writeFile
  const gate = Promise.withResolvers()
  let saving = false
  fsp.writeFile = async (path, data, ...args) => {
    if (!saving && path === join(host.home, `state.json.${process.pid}.tmp`) && JSON.parse(data).bots.b.sessionId === 's1') {
      saving = true
      await gate.promise
      throw new Error('team disk full')
    }
    return write(path, data, ...args)
  }
  syncBuiltinESMExports()
  let send, change
  try {
    await moveWriter(host, [said('first', 'first', 'e1')], 1)
    await until(() => saving)
    send = host.call('send', { sessionId: 'b', text: 'during write' })
    change = host.call('update-bot', { id: 'b', permission: 'read-only' })
    await until(() => target && [...modes.values()].includes('read-only'))
  } finally {
    gate.resolve()
    fsp.writeFile = write
    syncBuiltinESMExports()
  }
  const [accepted, tightened] = await Promise.all([send, change])
  await until(() => host.warnings.some(line => line.includes('team disk full')))
  await until(() => host.agentOf('b').calls.length)
  assert.equal(accepted.ok, true)
  assert.equal(tightened.ok, true)
  assert.equal(target, 'b')
  assert.equal(modes.get('b'), 'read-only')
  assert.equal(host.rt.chatOf('b'), 'b')
  assert.equal(host.state().bots.b.permission, 'read-only')
  assert.deepEqual(host.agentOf('b').calls.map(([, message]) => text(message)), ['first', 'during write'])
})

test('a failed team write cannot switch the live thread or wake the unpublished part', async t => {
  const host = await start({ services })
  t.after(host.stop)
  const save = host.rt.save
  host.rt.save = options => options?.required ? Promise.reject(new Error('team disk full')) : save(options)
  const pending = { callId: 'q1' }
  host.rt.state.questions.b = pending
  await moveWriter(host, [said('first', 'first', 'e1')])
  await until(() => host.warnings.some(line => line.includes('team disk full')))
  await until(() => host.agentOf('b').calls.length || host.agentOf('s1').calls.length)
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.equal(host.rt.chatOf('b'), 'b')
  assert.deepEqual(host.rt.state.bots.b.segments ?? [], [])
  assert.deepEqual(host.rt.state.questions, { b: pending })
  assert.deepEqual(host.agentOf('s1').calls, [])
  assert.deepEqual(host.agentOf('b').calls.map(([, message]) => text(message)), [PAUSE, 'first'])
})

test('the new chat is published only after its handoff is durable, then wakes once', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  let atWrite
  const flush = host.ctx.sessions.flush
  host.ctx.sessions.flush = async session => {
    if (session.id === 's1' && !atWrite) {
      const fresh = host.agentOf(session.id)
      atWrite = {
        saved: host.state().bots.b.sessionId,
        current: host.rt.chatOf('b'),
        pending: fresh.inbox.nextTurn.map(item => item.source?.handoff),
        started: fresh.calls.some(([kind]) => kind === 'followup'),
      }
    }
    await flush(session)
  }
  await moveWriter(host, [said('m1', 'continue', 'e1')])
  await until(() => host.archived.some(([id]) => id === 'b'))
  assert.deepEqual(atWrite, { saved: 'b', current: 'b', pending: [true], started: false })
  assert.equal(host.state().bots.b.sessionId, 's1')
  const calls = host.agentOf('s1').calls.filter(([kind]) => kind === 'followup')
  assert.equal(calls.filter(([, message]) => message.source?.handoff).length, 1)
})

test('a failed handoff write keeps the original chat current and preserves its waiting input', async (t) => {
  const host = await start({ fail: { flush: true }, services })
  t.after(host.stop)
  host.agentOf('b').inbox.nextTurn.push(said('h1', 'waiting input', 'e-held'))
  await moveWriter(host, [said('m1', 'Now build it', 'e-carry')])
  await until(() => host.infos.some(line => line.includes('input kept in part')))
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.equal(host.rt.chatOf('b'), 'b')
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'Now build it', 'waiting input'])
  assert.deepEqual(host.archived, [['s1', { stopActivity: true }]])
  assert.deepEqual(host.agentOf('s1').calls, [])
})

test('a switch without a durability listener cannot publish a new chat', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  host.ctx.sessions.flush = async () => false
  await moveWriter(host, [])
  await until(() => host.archived.length > 0)
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.equal(host.rt.chatOf('b'), 'b')
  assert.deepEqual(host.archived, [['s1', { stopActivity: true }]])
  assert.deepEqual(host.agentOf('s1').calls, [])
})

test('a handoff claimed by a concurrent turn is not sent twice', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const ensure = host.rt.ensureCapabilities
  let claimed
  host.rt.ensureCapabilities = async id => {
    if (id === 's1' && !claimed && host.rt.chatOf('b') === id) {
      const fresh = host.agentOf(id)
      claimed = fresh.inbox.nextTurn[0]
      if (claimed) fresh.inbox.remove(claimed.id)
    }
    return ensure(id)
  }
  await moveWriter(host, [said('m1', 'continue', 'e1')])
  await until(() => host.archived.some(([id]) => id === 'b'))
  assert.equal(claimed?.source?.handoff, true)
  const replies = host.agentOf('s1').calls.filter(([kind]) => kind === 'followup')
  assert.deepEqual(replies.map(([, message]) => text(message)), ['continue'])
})

test('a move that fails while the plugin unloads hands its input back to the part it left', async (t) => {
  // Flush the old inbox and the new handoff, then fail when handing the input on.
  const fail = { flush: 3 }
  const host = await start({ fail, services })
  t.after(host.stop)
  host.agentOf('b').inbox.nextTurn.push(said('h1', 'waiting input', 'e-held'))
  await moveWriter(host, [said('m1', 'Now build it', 'e-carry'), said('m2', 'and this too', 'e-carry2')])

  // The fresh part took over, then moving the input failed while unloaded.
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 's1')
  // The part stays marked until the restart pass hands the input on.
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })

  // carry went back in order at the front of next-turn; the held message stayed put.
  assert.deepEqual(inboxTexts(host.agentOf('b')), ['Now build it', 'and this too', 'waiting input'])
  assert.equal(host.warnings.length, 0)
  assert.ok(host.infos.some(line => line.includes('input kept in part')))
})

test('a move that never started keeps carry and one pause note in the inbox; a retry adds none', async (t) => {
  const fail = { create: true, flush: true }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.warnings.length, 0)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  // The part stayed put and kept its input, so it stays marked.
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })

  // A retry that also fails neither loses nor doubles the note; a folder move waits
  // out its retry cooldown, so the retry comes in as an overflow switch.
  const retry = () => Promise.all((host.ctx.listeners.get('agent/request-error') ?? [])
    .map(listener => listener({ agent: host.agentOf('b'), failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: AbortSignal.timeout(60_000) }, async () => undefined)))
  await retry()
  await until(() => host.infos.filter(line => line.includes('plugin unloaded')).length >= 2)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })

  // With the plugin live again the same input moves on — the note still only once.
  fail.create = false
  fail.flush = false
  await retry()
  await until(() => host.state().bots.b.sessionId === 's1' && host.state().switching?.b === undefined)
  const forwarded = host.agentOf('s1').calls.filter(([kind]) => kind === 'followup' || kind === 'inject').map(([, message]) => text(message))
  assert.equal(forwarded.filter(line => line === PAUSE).length, 1)
  assert.equal(forwarded.filter(line => line === 'keep me').length, 1)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [])
  // The move finished and nothing stayed behind, so the mark is gone.
  assert.deepEqual(host.state().switching, {})
})

test('an ordinary failure during the move is still a warning, not the unload note', async (t) => {
  const fail = { create: new Error('disk full'), flush: new Error('disk full') }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  await until(() => host.warnings.some(line => line.includes('was not handed on')))
  assert.equal(host.infos.filter(line => line.includes('plugin unloaded')).length, 0)
  // The input is back in the part's inbox even for an ordinary failure.
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
})

test('an ordinary failure in the move that never started wakes the part at once', async (t) => {
  const fail = { create: new Error('disk full'), flush: new Error('disk full') }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.warnings.some(line => line.includes('was not handed on')))
  const sends = host.agentOf('b').calls.filter(([kind]) => kind === 'send')
  // One wake on the first message, in the order the inbox kept them.
  assert.deepEqual(sends.map(([, message, target, wakeup]) => [text(message), target, wakeup]), [
    [PAUSE, 'next-turn', true],
    ['keep me', 'next-turn', false],
  ])
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  // An unload instead would not wake it: no send calls at all.
  const failOff = { create: true, flush: true }
  const silent = await start({ fail: failOff, services })
  t.after(silent.stop)
  await moveWriter(silent, [said('m1', 'keep me', 'e1')])
  await until(() => silent.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(silent.agentOf('b').calls.filter(([kind]) => kind === 'send').length, 0)
})

// #1501: a Bot's own chat may keep a part live in the background. A switch that fails
// there keeps its input in that part's thread, not in the foreground chat the user reads.
const BACKGROUND = {
  ...TEAM,
  bots: { ...TEAM.bots, b: { ...TEAM.bots.b, openParts: [{ sessionId: 'bb', segments: [] }] } },
}

test('a team write failure restores the background thread and its pending card', async t => {
  const host = await start({ services, state: BACKGROUND })
  t.after(host.stop)
  const bot = host.rt.botOf('b')
  bot.workDir = host.project
  const save = host.rt.save
  host.rt.save = options => options?.required ? Promise.reject(new Error('team disk full')) : save(options)
  const card = { callId: 'v1' }
  host.rt.state.views.bb = card
  assert.deepEqual(await host.preStep('bb', [said('m1', 'keep me', 'e1')], 2), { kind: 'reject' })
  await until(() => host.archived.length && host.agentOf('bb').calls.length)
  assert.equal(host.rt.chatOf('b'), 'b')
  assert.deepEqual(bot.openParts, [{ sessionId: 'bb', segments: [] }])
  assert.deepEqual(host.rt.state.views, { bb: card })
  assert.deepEqual(host.agentOf('b').calls, [])
  assert.deepEqual(host.agentOf('s1').calls, [])
  assert.deepEqual(host.agentOf('bb').calls.map(([, message]) => text(message)), [PAUSE, 'keep me'])
})

test('a background part that cannot move on keeps its input in its own thread', async (t) => {
  const host = await start({ services, state: BACKGROUND, fail: { create: new Error('disk full') } })
  t.after(host.stop)
  // The Bot's folder changed while its background part was still at work in the old one.
  host.rt.botOf('b').workDir = host.project
  assert.deepEqual(await host.preStep('bb', [said('m1', 'keep me', 'e1')], 2), { kind: 'reject' })
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  await settle()
  // The stopped input is handed to that part, and the foreground chat sees none of it.
  assert.deepEqual(host.agentOf('bb').calls.map(([kind, message, target, wakeup]) => [kind, text(message), target, wakeup]), [
    ['send', PAUSE, 'next-turn', true], ['send', 'keep me', 'next-turn', false],
  ])
  assert.deepEqual(host.agentOf('b').calls, [])
})

test('a marked earlier part hands its kept input on after a restart, once, and is archived', async (t) => {
  const fail = { flush: 3 }
  const host = await start({ fail, services })
  host.agentOf('b').inbox.nextTurn.push(said('h1', 'waiting input', 'e-held'))
  await moveWriter(host, [said('m1', 'Now build it', 'e-carry')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 's1')
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })
  await host.stop({ keep: true })

  // The restart: the kept input sits in the earlier part's (durable fake) inbox; a
  // copy of one message already reached the fresh part before the unload.
  const second = await start({ home: host.home, services })
  t.after(second.stop)
  second.agentOf('s1').inbox.nextTurn.push(said('m1-copy', 'Now build it', 'e-carry'))
  await second.rt.heldBack()

  const delivered = second.agentOf('s1').calls
    .filter(([kind, message]) => (kind === 'followup' || kind === 'inject') && message.source?.role !== 'handoff')
    .map(([, message]) => message.source?.exchangeId)
  assert.equal(delivered.filter(id => id === 'e-carry').length, 0) // already pending — not sent twice
  assert.equal(delivered.filter(id => id === 'e-held').length, 1)
  assert.deepEqual(inboxTexts(second.agentOf('b')), [])
  assert.deepEqual(second.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(second.state().switching, {})
})

test('a marked part that stayed current is woken for its kept input, once, in order', async (t) => {
  const fail = { create: true, flush: true }
  const host = await start({ fail, services })
  await moveWriter(host, [said('m1', 'keep me', 'e1'), said('m2', 'and me', 'e2')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })
  await host.stop({ keep: true })

  const second = await start({ home: host.home, services })
  t.after(second.stop)
  await second.rt.heldBack()

  // The inbox kept the input; the wake re-sends it through send() so the driver runs.
  const sends = second.agentOf('b').calls.filter(([kind]) => kind === 'send')
  assert.deepEqual(sends.map(([, message, target, wakeup]) => [text(message), target, wakeup]), [
    [PAUSE, 'next-turn', true],
    ['keep me', 'next-turn', false],
    ['and me', 'next-turn', false],
  ])
  assert.deepEqual(inboxTexts(second.agentOf('b')), [PAUSE, 'keep me', 'and me'])
  assert.deepEqual(second.state().switching, {})
})

// #571: archiving with stopActivity drops the tasks the earlier part still owns, so
// the archive waits for the task move the switch started.
test('an earlier part is stopped only after its tasks moved to the fresh part', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const order = []
  let release
  const moved = new Promise(resolve => { release = resolve })
  host.rt.moveSchedules = async (from, to) => { order.push(['move', from, to]); await moved }
  const archive = host.ctx.workspaceRegistry.archiveSession
  host.ctx.workspaceRegistry.archiveSession = async (id, options) => { order.push(['archive', id]); return archive(id, options) }
  await moveWriter(host, [])
  await until(() => order.length >= 1)
  await settle()
  assert.deepEqual(order, [['move', 'b', 's1']])
  release()
  await until(() => order.some(([kind]) => kind === 'archive'))
  assert.deepEqual(order, [['move', 'b', 's1'], ['archive', 'b']])
})

test('a failed task move leaves the earlier part unarchived and marked for retry', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  host.rt.moveSchedules = async () => { throw new Error('task storage unavailable') }
  await moveWriter(host, [])
  await until(() => host.warnings.some(line => line.includes('task storage unavailable')))
  await settle()
  assert.deepEqual(host.archived, [])
  assert.deepEqual(host.state().switching, { b: { botId: 'b' } })

  host.rt.moveSchedules = async () => {}
  await host.rt.heldBack()
  assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(host.state().switching, {})
})

test('unmarked earlier parts are never resolved by the restart pass', async (t) => {
  const host = await start({ services })
  await moveWriter(host, [])
  // The fresh part is the Bot's before the switch ends and drops its mark.
  await until(() => host.state().bots.b.sessionId === 's1' && Object.keys(host.state().switching).length === 0)
  await host.stop({ keep: true })

  const second = await start({ home: host.home, services })
  t.after(second.stop)
  await second.rt.heldBack()
  assert.equal(second.resolved.includes('b'), false)
})

test('a state write that fails as a switch ends is warned about, not left unhandled', async (t) => {
  const unhandled = []
  const note = (error) => { unhandled.push(error) }
  process.on('unhandledRejection', note)
  t.after(() => { process.off('unhandledRejection', note) })
  const host = await start({ services })
  t.after(host.stop)
  // The write that drops the switch's mark fails, as on a full disk.
  const save = host.rt.save
  host.rt.save = options => (host.rt.state.bots.b.sessionId === 's1' && Object.keys(host.rt.state.switching).length === 0
    ? Promise.reject(new Error('disk full'))
    : save(options))
  await moveWriter(host, [])
  await until(() => host.warnings.some(line => line.includes('did not finish') && line.includes('disk full')))
  await settle()
  assert.deepEqual(unhandled, [])
})

// A turn cut off at the output limit with nothing written, twice in a row, is the
// shape a route whose real window is smaller than configured leaves behind. The part
// moves on the way an overflow moves it, without a note at the same size (#1104).
const cutOffServices = { ...services, tokenMeter: { measure: () => ({ totalTokens: 129_000 }) } }
const GROUP_TEAM = {
  ...TEAM,
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' }, log: [], seq: 0, seen: {} } },
}
const cutOff = (host, sessionId, turn) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'turn/end', { turn, reason: { kind: 'max-tokens' } })
}
const finished = (host, sessionId, turn) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } })
}

for (const change of ['tighten', 'remove group override', 'reject']) {
  test(`a preset change during the handoff is effective before publication: ${change}`, async t => {
    const group = change === 'remove group override'
    const state = structuredClone(group ? GROUP_TEAM : TEAM)
    if (group) state.rooms.r1.permission = 'workspace-write'
    else state.bots.b.permission = 'workspace-write'
    const modes = new Map()
    const permissionPresets = {
      catalog: () => ({ defaultPreset: 'read-only', options: [] }),
      resolve: name => ({ value: name }),
      set(session, name) {
        if (change === 'reject' && session.id === 's1' && name === 'read-only') throw new Error('preset rejected')
        modes.set(session.id, name)
      },
    }
    const host = await start({ services: { ...cutOffServices, permissionPresets }, state })
    t.after(host.stop)
    const writes = []
    let reply
    host.ctx.sessions.flush = async session => {
      if (session.id !== 's1') return
      writes.push(modes.get(session.id))
      if (writes.length === 1) reply = group
        ? await host.call('update-room', { id: 'r1', permission: null })
        : await host.call('update-bot', { id: 'b', permission: 'read-only' })
    }
    if (group) {
      for (const turn of [1, 2]) {
        cutOff(host, 'gb', turn)
        host.ctx.emit('agent/status', { agent: host.agentOf('gb'), status: 'idle' })
        await settle()
      }
    } else await moveWriter(host, [])
    await until(() => host.archived.length > 0)
    assert.equal(reply?.ok, true)
    if (change === 'reject') {
      assert.equal(host.rt.chatOf('b'), 'b')
      assert.deepEqual(host.agentOf('s1').calls, [])
    } else {
      assert.equal(group ? host.state().rooms.r1.sessions.b : host.rt.chatOf('b'), 's1')
      assert.equal(modes.get('s1'), 'read-only')
      assert.deepEqual(writes, ['workspace-write', 'read-only'])
    }
  })
}

test('a Bot cut off at the output limit with nothing written moves on to a fresh part', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    cutOff(host, 'b', turn)
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')

  // The diagnostics name the route and the input size, so a wrong window is findable.
  const entries = (await host.rt.diagnostics.entries()).filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(entries.length, 2)
  assert.match(entries[0].text, /^the turn was cut off at the output limit before it wrote anything \(gateway\/step-5, 129000 tokens in\)$/)
  assert.deepEqual([entries[0].level, entries[0].bot, entries[0].where], ['warn', 'Writer', 'own chat'])

  // The old part is archived and the fresh one opens with the deterministic handoff:
  // no model call, and the cut-off turn is not replayed.
  await until(() => host.archived.length > 0)
  assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  const handoff = text(host.agentOf('s1').calls.find(([kind]) => kind === 'followup')[1])
  assert.match(handoff, /^\[Handoff · part 2\]/)
  assert.match(handoff, /kept being cut off at the output limit/)
  assert.match(handoff, /Nothing needs an answer now/)
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})

test('a turn that finished in between resets the count, so one cut-off does not move the part', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  cutOff(host, 'b', 1)
  idle()
  await settle()
  finished(host, 'b', 2)
  idle()
  await settle()
  cutOff(host, 'b', 3)
  idle()
  await settle()
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

test('a cut-off turn that wrote text does not move the part without usage to tell it apart', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    // No usage: the model's output limit cannot be ruled out, so this stays a cut-off
    // answer and the part stays.
    host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: `Half ${turn}` }] } })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    idle()
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

// #1461: an OpenAI-compatible route whose real window is smaller than the declared one
// stops an oversized request with finish `length` and a short answer, not an error. The
// turn wrote a line, so #1109's nothing-written count never moved the part, and every
// later turn stopped at the same wall.
const shortCutOff = (host, turn, usage) => {
  host.emit('b', 'turn/start', { turn })
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: `Half ${turn}` }] }, usage })
  host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
}

test('a short answer cut off twice in a row makes room like an overflow', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  // The second turn reads most of its prompt from the provider's cache: the request is
  // still the whole prompt, so it counts the same.
  const sizes = [{ inputTokens: 129_000, outputTokens: 40 }, { inputTokens: 4_000, cacheReadTokens: 125_000, outputTokens: 40 }]
  for (const [index, usage] of sizes.entries()) {
    shortCutOff(host, index + 1, usage)
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')
  // The diagnostics name the route, the input and what came out, so the too-large
  // window can be found from them.
  const entries = (await host.rt.diagnostics.entries()).filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(entries.length, 2)
  assert.match(entries[0].text, /the turn was cut off at the output limit, so its answer is not complete \(gateway\/step-5, 129000 tokens in, 40 tokens out\)$/)
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})

test('a cut-off at the model output limit is not a window cut, so the part stays', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    shortCutOff(host, turn, { inputTokens: 129_000, outputTokens: 120_000 })
    idle()
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

test('a group conversation cut off with nothing written moves on too', async (t) => {
  const host = await start({ services: cutOffServices, state: GROUP_TEAM })
  t.after(host.stop)
  const agent = host.agentOf('gb')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    cutOff(host, 'gb', turn)
    idle()
    await settle()
  }
  await until(() => host.state().rooms.r1.sessions.b === 's1')
  assert.equal(host.state().rooms.r1.segments.b[0].fallback, 'cutoff')
  // The old part is archived just after the switch is saved.
  await until(() => host.archived.length > 0)
  assert.deepEqual(host.archived, [['gb', { stopActivity: true }]])
})

test('a group member keeps its original thread when the team cannot save the new part', async t => {
  const host = await start({ services: cutOffServices, state: GROUP_TEAM })
  t.after(host.stop)
  const room = host.rt.roomOf('r1')
  const save = host.rt.save
  host.rt.save = options => options?.required ? Promise.reject(new Error('team disk full')) : save(options)
  for (const turn of [1, 2]) {
    cutOff(host, 'gb', turn)
    host.ctx.emit('agent/status', { agent: host.agentOf('gb'), status: 'idle' })
    await settle()
  }
  await until(() => host.archived.length > 0)
  assert.equal(room.sessions.b, 'gb')
  assert.equal(host.state().rooms.r1.sessions.b, 'gb')
  assert.deepEqual(room.segments?.b ?? [], [])
  assert.deepEqual(host.archived, [['s1', { stopActivity: true }]])
  assert.deepEqual(host.agentOf('s1').calls, [])
})

test('stream-only usage on assistant/message also detects premature window cut-offs', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    host.emit('b', 'assistant/message', {
      message: { content: [{ type: 'text', text: `Half ${turn}` }] },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 129_000, outputTokens: 40 } } }],
    })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})


test('a configured small output limit is an ordinary cutoff, including reasoning-only output', async t => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'small-budget', maxTokens: 1024 } })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    host.emit('b', 'assistant/message', { message: { content: [] }, usage: { inputTokens: 129000, outputTokens: 1024 } })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    host.ctx.emit('agent/status', { agent, status: 'idle' })
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})
