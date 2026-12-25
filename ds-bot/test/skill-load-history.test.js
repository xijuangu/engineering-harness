import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as indexInstall } from '../src/host/chat-index.js'
import { install as partsInstall, skillLoadLine } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

// A Skill load is a tool result whose call is the `skill` tool. Any tool can print
// `<skill_content name="…">` and a failed call can carry an error body, so the result
// alone is not enough: the public call id decides.

const SKILL_BODY = name => `<skill_content name="${name}">\n<skill_instructions>Follow ${name}.</skill_instructions>\n</skill_content>`
const userMessage = (seq, text) => ({ seq, time: 1000 + seq, type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
const toolCall = (seq, callId, name, args = {}) => ({ seq, time: 1000 + seq, type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } })
const toolResult = (seq, callId, content, isError = false) => ({
  seq, time: 1000 + seq, type: 'tool/result',
  data: { callId, message: { toolCallId: callId, content, ...(isError ? { isError: true } : {}) } },
})
const skillBody = (seq, callId, name) => toolResult(seq, callId, SKILL_BODY(name))
const failedSkill = (seq, callId, name) => toolResult(seq, callId, `skill "${name}" is unknown or no longer available`, true)

function pageOf(events, pageSize) {
  return async ({ throughSeq, beforeSeq, maxMessages }) => {
    const cap = beforeSeq === undefined ? throughSeq : Math.min(throughSeq, beforeSeq - 1)
    const eligible = events.filter(event => event.seq <= cap)
    const records = eligible.slice(-Math.min(maxMessages, pageSize))
    return { records: records.map(event => ({ event })), hasMore: eligible.length > records.length }
  }
}

function hostRuntime(events, pageSize, home) {
  const ctx = fakeContext()
  ctx.sessionController = { page: pageOf(events, pageSize) }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: { b1: { id: 'b1', sessionId: 's1' } }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {},
    save: async () => {},
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    isMain: () => false,
    chatOf: () => 's1',
    sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1',
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    teamTools: [],
    live: new Map(),
    groupSessionsOf: () => [],
    unreadOf: () => [],
    clock: () => 'now',
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    partsOfThread: () => rt.partsOf(),
    eventAt: seq => events.find(event => event.seq === seq),
    eventsBackwards: async function* () { for (const event of [...events].reverse()) yield event },
    resolveAgent: async () => ({ session: { seq: events.at(-1).seq + 1, id: 's1' } }),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    sessionTitle: { rename: async () => {} },
    deliver: async () => {},
    teamFolder: () => '/tmp/team',
    sessionTokens: () => undefined,
    displayItems: async () => [],
    earlierPage: async () => ({}),
    chatPage: async () => ({}),
    followFolder: async () => {},
    heldBack: () => [],
  }
  partsInstall(rt)
  return rt
}

// The real chat index over a fake public Session history.
function indexed(events, { pageSize = 2, home } = {}) {
  const rt = hostRuntime(events, pageSize, home)
  rt.partLines = async function* () { throw new Error('the indexed read must not scan the logs') }
  indexInstall(rt)
  return { rt, dispose: () => rt.ctx.dispose() }
}

test('a Skill load line needs the skill call, not just its text', () => {
  const exported = toolResult(0, 'b1', SKILL_BODY('tdd'))
  assert.equal(skillLoadLine(exported, 'session-part-1'), undefined, 'ordinary tool output is not a Skill load')
  const errored = toolResult(1, 's1', SKILL_BODY('tdd'), true)
  assert.equal(skillLoadLine(errored, 'session-part-1'), undefined, 'an error result alone is not a loaded body')
  const call = { name: 'skill', args: { name: 'tdd' } }
  assert.equal(skillLoadLine(errored, 'session-part-1', call), '[Skill load] tdd · failed · Session session-part-1')
  assert.equal(skillLoadLine(toolResult(2, 's1', SKILL_BODY('tdd')), 'session-part-1', call), '[Skill load] tdd · loaded · Session session-part-1')
  assert.equal(skillLoadLine(exported, 'session-part-1', { name: 'bash', args: {} }), undefined)
})

test('the indexed history keeps only the Skill calls, across the pages that hold them', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-skill-index-'))
  let current
  t.after(async () => {
    await current?.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const home = join(dir, 'home')
  mkdirSync(home)
  const events = [
    userMessage(0, 'Read the module.'),
    toolCall(1, 'b1', 'bash', { command: 'cat notes.txt' }),
    toolResult(2, 'b1', `A note quotes ${SKILL_BODY('tdd')}`),
    toolCall(3, 's1', 'skill', { name: 'tdd' }),
    userMessage(4, 'Keep working.'),
  ]
  current = indexed(events, { home })
  const { rt } = current
  await rt.searchOwnChat('b1', 'Read')
  // A read indexed the call before its result arrived: the result must find the
  // call in an earlier page.
  events.push(skillBody(5, 's1', 'tdd'))
  events.push(toolCall(6, 'b2', 'bash', { command: 'grep code-review notes.txt' }))
  events.push(toolResult(7, 'b2', SKILL_BODY('code-review'), true))
  events.push(toolCall(8, 's2', 'skill', { name: 'grilling' }))
  events.push(failedSkill(9, 's2', 'grilling'))
  const tdd = await rt.searchOwnChat('b1', 'tdd')
  assert.deepEqual(tdd.lines.map(line => line.replace(/^\[#\d+ · [^\]]+\] /, '')), [
    '[Skill load] tdd · loaded · Session s1',
  ])
  const review = await rt.searchOwnChat('b1', 'code-review')
  assert.deepEqual(review.lines, [], 'an error body from another tool is not a Skill load')
  const grilling = await rt.searchOwnChat('b1', 'grilling')
  assert.deepEqual(grilling.lines.map(line => line.replace(/^\[#\d+ · [^\]]+\] /, '')), [
    '[Skill load] grilling · failed · Session s1',
  ])

  // The same lines come back after the index is thrown away and rebuilt.
  await current.dispose()
  current = undefined
  rmSync(join(home, 'chat-index.sqlite'), { force: true })
  rmSync(join(home, 'chat-index.sqlite-wal'), { force: true })
  rmSync(join(home, 'chat-index.sqlite-shm'), { force: true })
  current = indexed(events, { home })
  const again = await current.rt.searchOwnChat('b1', 'tdd')
  assert.deepEqual(again.lines.map(line => line.replace(/^\[#\d+ · [^\]]+\] /, '')), [
    '[Skill load] tdd · loaded · Session s1',
  ])
})

test('the latest read keeps its message count when Skill rows are newer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-skill-latest-'))
  const home = join(dir, 'home')
  mkdirSync(home)
  const events = Array.from({ length: 12 }, (_, index) => userMessage(index, `message number ${index + 1}`))
  for (let index = 0; index < 6; index += 1) {
    events.push(toolCall(12 + index * 2, `s${index}`, 'skill', { name: `skill-${index}` }))
    events.push(skillBody(13 + index * 2, `s${index}`, `skill-${index}`))
  }
  const { rt, dispose } = indexed(events, { home })
  t.after(async () => {
    await dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const lines = await rt.latestOwnChat('b1')
  assert.equal(lines.length, 12, 'Skill rows do not take the place of recent messages')
  assert.ok(lines[0].endsWith('User: message number 1'))
  assert.ok(lines.at(-1).endsWith('User: message number 12'))
})

test('the degraded history scan makes the same Skill call decision', async () => {
  const events = [
    userMessage(0, 'Read the module.'),
    toolCall(1, 'b1', 'bash', { command: 'cat notes.txt' }),
    toolResult(2, 'b1', `A note quotes ${SKILL_BODY('tdd')}`),
    toolCall(3, 's1', 'skill', { name: 'tdd' }),
    skillBody(4, 's1', 'tdd'),
    toolCall(5, 's2', 'skill', { name: 'code-review' }),
    toolResult(6, 's2', SKILL_BODY('code-review'), true),
  ]
  const rt = hostRuntime(events, 2)
  const lines = []
  for await (const line of rt.partLines('s1', AbortSignal.timeout(5_000), { tools: true })) lines.push(line.text)
  assert.deepEqual(lines, [
    '[Skill load] code-review · failed · Session s1',
    '[Skill load] tdd · loaded · Session s1',
    'User: Read the module.',
  ])
})
