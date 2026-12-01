import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installHandoffs } from '../src/host/handoffs.js'

// list_bots reports what a Bot is doing now. A review axis is a real task: the line
// names the Ticket or batch, the attempt and the axis. A legacy record without those
// fields reads as a generic engineering task, never "Ticket undefined #undefined".
function host(t, task) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-task-status-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bot = { id: 'b', name: 'Standards', role: 'Standards', sessionId: 'b', tasks: [{ ...task, sessionId: 'task-sess', status: 'running' }] }
  const state = { bots: { b: bot }, works: {}, questions: {}, views: {} }
  const taskOwners = new Map([['task-sess', { botId: 'b', task: bot.tasks[0] }]])
  const rt = {
    ctx: {}, state, home,
    save: async () => {},
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId ?? id,
    groupSessionsOf: () => [],
    taskSessionsOf: botId => (state.bots[botId]?.tasks ?? []).map(entry => entry.sessionId),
    taskOf: id => taskOwners.get(id),
    groupOwners: new Map(),
    roomOf: () => undefined,
    live: new Map([['task-sess', { turn: {}, since: Date.now(), info: undefined }]]),
    doingOf: () => undefined,
    approvalsView: () => [],
    switchJobs: () => [],
    unreadOf: () => [],
  }
  installHandoffs(rt)
  return rt
}

test('list_bots names the real Ticket attempt and axis for a review task', async t => {
  const rt = host(t, { kind: 'ticket', id: 'doc-review', attempt: 2, role: 'standards' })
  const status = rt.statusOf('b')
  assert.match(status, /on Ticket doc-review #2 as standards/)
  assert.doesNotMatch(status, /undefined/)
})

test('list_bots names the batch and axis without an attempt number for a batch review', async t => {
  const rt = host(t, { kind: 'batch', id: 'spec-batch', role: 'spec' })
  const status = rt.statusOf('b')
  assert.match(status, /on batch spec-batch as spec/)
  assert.doesNotMatch(status, /undefined|#/)
})

test('list_bots reads a legacy nameless review task as a generic engineering task', async t => {
  const rt = host(t, { kind: 'task', role: 'review' })
  const status = rt.statusOf('b')
  assert.match(status, /on an engineering task/)
  assert.doesNotMatch(status, /undefined|as review/)
})