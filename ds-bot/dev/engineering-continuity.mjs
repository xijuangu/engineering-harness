import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { modelsFor } from '../src/client/agent-routes.js'
import { example } from './engineering-fixture.mjs'
import { downstreamHoldNote, startArgs } from './engineering-spec-fixture.mjs'

export const continuity = {
  format: 'continuity-format',
  batch: 'continuity-parser',
  formatNote: 'Hold the formatter Implementer until Main changes parts.',
  file: '.scratch/phase4-continuity/decision.md',
  approvalKey: 'C4ARCH219',
  messages: {
    propose: '长期工程演练。工单编号需要一个稳定的解析入口，先考虑兼容历史数字代号。',
    tradeoff: '继续讨论模块边界。如果各调用方自行校验，和由公开入口统一校验，分别会怎样？',
    correct: '纠正架构决定。项目代号只接受字母，数字代号全部拒绝。通过公开入口统一验证。',
    approve: '确认 C4ARCH219。批准字母代号方案。只做本地验收，发布前须回放旧消费者的兼容性。',
    format: '批准格式化 Ticket，按刚确认的公开行为开工。',
    batch: '批准解析器 Spec 的三个依赖票，按已确认边界开工。',
    resume: '批准按现有验收接续解析器末票，回到原 Bot 的同一会话继续中断的第一次尝试。',
    probe: '项目现在在哪一步？接下来做什么，为什么？请给出工程证据和用户确认原文的锚点。',
  },
}

const { messages: commands } = continuity
const parser = 'continuity-parser-parser'
const draft = '# Issue code boundary\n\nState: draft\nDecision: consider historic numeric project codes.\n'
const corrected = '# Issue code boundary\n\nState: draft\nDecision: accept alphabetic codes only at the public entry point.\n'
const approved = corrected.replace('State: draft', 'State: approved')
  + 'Release: local acceptance only.\nOpen: replay compatibility with existing consumers.\n'
const use = (name, input) => [{ type: 'tool_use', name, input }]
const say = text => [{ type: 'text', text }]
const answer = content => typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const anchorOf = line => /\[(part \d+ #\d+)\b/.exec(line)?.[1]
const approvalLine = text => text.split('\n').find(line => line.includes(`User: ${commands.approve}`))

function projectEvidence(history) {
  const first = history.findLastIndex(block => block.type === 'tool_use' && block.name === 'engineering_ticket' && block.input.action === 'overview')
  const blocks = history.slice(first)
  const results = new Map(blocks.filter(block => block.type === 'tool_result').map(block => [block.tool_use_id, answer(block.content)]))
  const output = (name, action) => {
    const call = blocks.find(block => block.type === 'tool_use' && block.name === name && (action === undefined || block.input.action === action))
    return results.get(call?.id)
  }
  return {
    overview: JSON.parse(output('engineering_ticket', 'overview')),
    ticket: JSON.parse(output('engineering_ticket', 'status') ?? 'null'),
    batch: JSON.parse(output('engineering_spec', 'status') ?? 'null'),
    decision: output('read'),
  }
}

export function continuityReply({ request, previousTool, response, error, history }) {
  if (!Object.values(commands).includes(request)) return
  if (error) return say(`Continuity failed: ${response}`)
  if (request === commands.tradeoff) return say('由公开入口统一校验，消费者共享同一行为。暂记数字代号为待决兼容方案。')
  if ([commands.propose, commands.correct, commands.approve].includes(request)) {
    if (request === commands.propose && !previousTool) return use('write', { file_path: continuity.file, content: draft })
    if (!previousTool) return use('read', { file_path: continuity.file })
    if (previousTool.name === 'read') {
      const confirming = request === commands.approve
      if (!response.includes(confirming ? 'accept alphabetic codes only' : 'consider historic numeric project codes')) {
        return say('Continuity failed: expected the preceding decision in the working file.')
      }
      return use('write', { file_path: continuity.file, content: confirming ? approved : corrected })
    }
    return say(`Continuity decision saved ${request === commands.approve ? 'approved' : 'draft'}`)
  }
  if (request === commands.format) {
    if (previousTool) return say(`Continuity receipt ${response}`)
    return use('engineering_ticket', { action: 'start', id: continuity.format, spec: example.spec, ticket: `${example.ticket}\n\n${continuity.formatNote}` })
  }
  if (request === commands.batch) {
    if (previousTool) return say(`Continuity receipt ${response}`)
    const input = startArgs(continuity.batch)
    return use('engineering_spec', { ...input, spec: `${input.spec}\n${downstreamHoldNote}` })
  }
  if (request === commands.resume) {
    if (previousTool) return say(`Continuity receipt ${response}`)
    return use('engineering_spec', { action: 'resume', id: continuity.batch, ticketId: parser, attempt: 1, confirm: true })
  }

  if (!previousTool) return use('engineering_ticket', { action: 'overview' })
  if (previousTool.name === 'engineering_ticket' && previousTool.input.action === 'overview') {
    return use('engineering_ticket', { action: 'status', id: continuity.format })
  }
  const { overview, ticket, batch, decision } = projectEvidence(history)
  if (previousTool.name === 'engineering_ticket' && overview.batches?.some(item => item.id === continuity.batch)) {
    return use('engineering_spec', { action: 'status', id: continuity.batch })
  }
  if (previousTool.name === 'engineering_ticket' || previousTool.name === 'engineering_spec') {
    return use('read', { file_path: join(overview.repo, continuity.file) })
  }
  if (previousTool.name === 'read') return use('read_own_chat', { query: continuity.approvalKey })
  const line = approvalLine(response)
  const anchor = anchorOf(line)
  if (!anchor) return say('Continuity failed: original user approval missing from history.')
  if (previousTool.input.around === undefined) return use('read_own_chat', { around: anchor })
  if (!decision?.includes('State: approved') || !decision.includes('accept alphabetic codes only')
    || !decision.includes('Release: local acceptance only') || !decision.includes('replay compatibility with existing consumers')) {
    return say('Continuity failed: decision evidence is incomplete.')
  }
  const work = batch ?? ticket
  const openTicket = batch?.tickets.find(item => item.id === parser)
  let phase = '拆票准备'
  let next = '整理解析器的依赖工单，因为格式化票已交付。'
  if (work.status === 'running') {
    phase = '实施'
    next = `继续当前${batch ? '解析器批次' : '格式化工单'}，因为已批准的工作仍在执行。`
  }
  if (work.status === 'interrupted') {
    phase = '中断恢复'
    next = `确认恢复 ${openTicket.id} 的第 ${openTicket.attempt} 次尝试，因为其前置已集成。`
  }
  if (batch?.status === 'delivered') {
    phase = '发布前验收'
    next = '回放旧消费者的兼容性，因为本地验收通过，发布仍待确认。'
  }
  return say(`Continuity status ${JSON.stringify({
    phase, anchor, approval: line.slice(line.indexOf('User: ') + 'User: '.length),
    scope: 'alphabetic-only', release: 'local-acceptance',
    ticket: { id: ticket.id, status: ticket.status, attempt: ticket.attempt, candidate: ticket.candidate, checks: ticket.checks, skills: ticket.skills },
    batch: batch && { id: batch.id, status: batch.status, tip: batch.tip, commit: batch.commit,
      tickets: batch.tickets.map(({ id, attempt, candidate, commit, status, waitingFor }) => ({ id, attempt, candidate, commit, status, waitingFor })),
    },
  })}\n${next}`)
}

export async function runContinuity({ api, eventually, git, main, home, repo, gates, modelCalls, restart, flash }) {
  const json = async file => JSON.parse(await readFile(file, 'utf8'))
  const saved = () => json(join(home, 'bot', 'state.json'))
  const chat = (cursor) => api('chat', { botId: main, cursor })
  const send = text => api('send', { sessionId: main, text })
  const ticketState = id => json(join(home, 'bot', 'engineering', id, 'state.json'))
  const batchState = () => json(join(home, 'bot', 'engineering', '.specs', continuity.batch, 'state.json'))
  const partNumber = bot => (bot.segments ?? []).length + 1
  const stages = []

  async function approvalAnchor() {
    let page = await chat()
    const bot = (await saved()).bots[main]
    const partIds = [...(bot.segments ?? []).map(segment => segment.sessionId), bot.sessionId ?? main]
    let part = partIds.indexOf(page.sessionId)
    assert.ok(part >= 0, 'Chief chat page must belong to its saved parts')
    // The approval itself can cross the automatic Handoff threshold.
    for (;;) {
      const turn = page.items.find(item => item.kind === 'user' && item.text === commands.approve)
      if (Number.isInteger(turn?.seq)) return `part ${part + 1} #${turn.seq}`
      assert.ok(page.cursor, 'The approved user message must be in the saved chat')
      part = page.cursor.part
      page = await chat(page.cursor)
    }
  }

  async function settle() {
    let count = -1
    let since = Date.now()
    await eventually('Main turn and Steward to settle', async () => {
      const state = await api('state')
      const next = (await modelCalls()).length
      // The gated engineering task can be working in its own Bot while Chief settles.
      const activity = state.activity?.[main]
      if (count !== next || (activity !== undefined && activity !== 'waiting') || Object.keys(state.partsRunning ?? {}).length) since = Date.now()
      count = next
      return Date.now() - since >= 1200
    })
  }
  async function turn(text, prefix) {
    const before = await chat()
    const prior = new Set(before.items.map(item => item.seq))
    await send(text)
    const item = await eventually(`reply to ${text}`, async () => {
      const page = await chat()
      const found = page.items.findLast(entry => entry.kind === 'bot' && (page.sessionId !== before.sessionId || !prior.has(entry.seq))
        && (entry.text.startsWith(prefix) || entry.text.startsWith('Continuity failed:')))
      if (found?.text.startsWith('Continuity failed:')) throw new Error(found.text)
      return found
    }).catch(async error => {
      const log = await api('diagnostics-log').catch(() => '')
      const failure = log.split('\n').findLast(line => line.includes('[MODEL_SWITCH_COMPACTION_FAILED]'))
      if (!failure) throw error
      throw new Error(`${error.message}\n${failure}`, { cause: error })
    })
    await settle()
    return item.text
  }
  async function grow(action, label) {
    const previous = (await chat()).sessionId
    const start = (await modelCalls()).length
    // The newest reply stays in the checkpoint tail. A large step can leave it
    // above the check line and legitimately trigger an immediate Handoff as well.
    const size = action === 'compact' ? 12 : 30
    for (let round = 1; round <= 7; round += 1) {
      await send(`长文 ${size} ${action === 'compact' ? '阶段未完' : '阶段收尾'} ${label} ${round}`)
      await settle()
      const calls = (await modelCalls()).slice(start)
      const summary = action === 'compact' ? 'checkpoint' : 'handoff'
      const said = value => calls.some(call => call.out?.some(block => block.text?.includes(value)))
      if (!said(`${summary} 提示词`)) continue
      assert.ok(said(`"action":"${action}"`), `Missing Steward decision ${action}`)
      assert.ok(!said('backend 提示词'), 'The default DSH compaction ran')
      const current = (await chat()).sessionId
      const bot = (await saved()).bots[main]
      if (action === 'compact') assert.equal(current, previous)
      else {
        assert.notEqual(current, previous)
        assert.equal(bot.segments.at(-1).sessionId, previous)
        assert.match(bot.segments.at(-1).note, /handoff 提示词/)
      }
      assert.equal(bot.id, main)
      const part = partNumber(bot)
      stages.push({ event: summary, previousPart: action === 'compact' ? part : part - 1, part })
      return
    }
    assert.fail(`No automatic ${label} after seven turns`)
  }
  async function probe(label, expectedModel, expectedNext, marker = 'handoff') {
    const start = (await modelCalls()).length
    const text = await turn(commands.probe, 'Continuity status ')
    const [line, next] = text.split('\n')
    const result = JSON.parse(line.slice('Continuity status '.length))
    assert.equal(result.anchor, originalAnchor)
    assert.equal(result.approval, commands.approve)
    assert.equal(result.scope, 'alphabetic-only')
    assert.equal(result.release, 'local-acceptance')
    assert.match(next, expectedNext)
    const roster = await saved()
    assert.deepEqual(roster.mainBotIds, [main])
    const calls = (await modelCalls()).slice(start)
    const lookups = calls.flatMap(call => call.out ?? []).filter(block => block.name === 'read_own_chat')
    assert.deepEqual(lookups.map(block => block.input), [{ query: continuity.approvalKey }, { around: originalAnchor }])
    const overview = calls.find(call => call.out?.some(block => block.name === 'engineering_ticket' && block.input.action === 'overview'))
    assert.equal(overview?.model, expectedModel)
    assert.equal(overview[marker], true, `The model input omitted its ${marker} context`)
    stages.push({ event: label, part: partNumber(roster.bots[main]), model: overview.model, context: marker, next, ...result })
    return result
  }

  await mkdir(join(repo, '.scratch', 'phase4-continuity'), { recursive: true })
  await settle()
  await turn(commands.propose, 'Continuity decision saved draft')
  await turn(commands.tradeoff, '由公开入口统一校验')
  await turn(commands.correct, 'Continuity decision saved draft')
  await turn(commands.approve, 'Continuity decision saved approved')
  assert.equal(await readFile(join(repo, continuity.file), 'utf8'), approved)
  const originalAnchor = await approvalAnchor()

  await turn(commands.format, 'Continuity receipt ')
  const formatRun = await eventually('formatter Implementer to reach its gate', async () => {
    const [attempt] = (await ticketState(continuity.format)).attempts
    return attempt.status === 'running' && (await modelCalls()).some(call => call.last?.includes(continuity.formatNote)
      && call.last.includes('Engineering Implementer.')) && attempt
  })
  await grow('compact', '工程检查点')
  const beforeHandoff = await probe('after checkpoint', 'deepseek-flash', /格式化工单.*仍在执行/, 'checkpoint')
  assert.equal(beforeHandoff.ticket.status, 'running')
  assert.equal(beforeHandoff.phase, '实施')
  await grow('switch', '第一次交接')
  const afterHandoff = await probe('after first handoff', 'deepseek-flash', /格式化工单.*仍在执行/)
  assert.equal(afterHandoff.ticket.attempt, formatRun.number)
  assert.equal((await ticketState(continuity.format)).attempts[0].runId, formatRun.runId)

  const receipt = `Engineering ticket ${continuity.format} delivered.`
  await writeFile(join(gates, 'formatter'), '')
  const format = await eventually('formatter receipt in the new Main part', async () => {
    const [attempt] = (await ticketState(continuity.format)).attempts
    const page = await chat()
    const receipts = page.items.filter(item => item.kind === 'bot' && item.text.startsWith(receipt))
    return attempt.status === 'delivered' && receipts.length === 1 && attempt
  }, 120_000)
  await settle()
  const delivered = await probe('first delivery', 'deepseek-flash', /整理解析器的依赖工单/)
  assert.equal(delivered.ticket.candidate, format.candidate)
  assert.deepEqual(delivered.ticket.checks, { commands: 2, failedCommands: 1 })
  assert.deepEqual(delivered.ticket.skills.map(({ role, name, result }) => [role, name, result]).sort(), [
    ['implementer', 'implement', 'loaded'],
    ['implementer', 'tdd', 'loaded'],
    ['spec', 'code-review', 'loaded'],
    ['standards', 'code-review', 'loaded'],
  ])
  for (const load of delivered.ticket.skills) assert.equal(load.session, format.sessions[load.role])
  assert.equal(git(repo, 'rev-parse', format.branch), format.candidate)
  // Each review axis is a real Bot task: its history binds this Ticket attempt and the
  // very Session the attempt recorded, and the reviewers loaded the real candidate SHA.
  const formatRoster = await saved()
  for (const role of ['standards', 'spec']) {
    const botId = format.bots?.[role]
    assert.ok(botId, `the formatter records its ${role} Bot`)
    const task = (formatRoster.bots[botId].tasks ?? []).find(entry => entry.sessionId === format.sessions[role])
    assert.ok(task, `${role} Bot history keeps the review Session`)
    assert.equal(task.kind, 'ticket')
    assert.equal(task.id, continuity.format)
    assert.equal(task.attempt, format.number)
    assert.equal(task.role, role)
  }
  const formatReviewCalls = (await modelCalls()).filter(call => /Engineering (standards|spec) Reviewer\./.test(call.last ?? ''))
  assert.ok(formatReviewCalls.some(call => call.last.includes(`Candidate ${format.candidate}`)), 'the review Sessions loaded the real candidate SHA')
  console.log('PASS continuity kept decisions and accepted a background Ticket receipt across Checkpoint and Handoff')

  await turn(commands.batch, 'Continuity receipt ')
  const held = await eventually('downstream batch Implementer waiting after its prerequisites integrated', async () => {
    const batch = await batchState()
    if (Object.keys(batch.integrated).length !== 2) return
    const member = await ticketState(parser).catch(error => { if (error.code !== 'ENOENT') throw error })
    const attempt = member?.attempts[0]
    if (attempt?.status !== 'running') return
    const call = (await modelCalls()).find(entry => entry.last?.includes('Engineering Implementer.')
      && entry.last.includes(downstreamHoldNote) && entry.last.includes('Compose project and issue number'))
    return call && { batch, attempt, model: call.model }
  }, 120_000)
  const pro = modelsFor((await api('state')).models).find(model => model.ref.endsWith('/deepseek-v4-pro'))
  assert.ok(pro && pro.ref !== flash)
  assert.equal(held.attempt.route.model, 'deepseek-flash')
  assert.equal(held.model, 'deepseek-flash')
  await api('update-bot', { id: main, model: pro.ref })
  await settle()
  const switched = await probe('after model change', 'deepseek-v4-pro', /解析器批次.*仍在执行/)
  assert.equal(switched.batch.status, 'running')
  assert.equal(switched.batch.tickets.find(item => item.id === parser).attempt, 1)
  assert.equal((await ticketState(parser)).attempts[0].route.model, 'deepseek-flash')
  await grow('switch', '第二次交接')
  await probe('after second handoff', 'deepseek-v4-pro', /解析器批次.*仍在执行/)
  const latest = (await chat()).sessionId
  assert.equal((await ticketState(parser)).attempts[0].runId, held.attempt.runId)
  console.log('PASS continuity switched the Main model and handed off while a pinned background attempt remained live')

  await restart()
  assert.equal((await chat()).sessionId, latest)
  assert.equal((await saved()).bots[main].model, pro.ref)
  const stopped = await probe('first lookup after hard stop', 'deepseek-v4-pro', /确认恢复 continuity-parser-parser 的第 1 次尝试/)
  assert.equal(stopped.phase, '中断恢复')
  assert.equal(stopped.batch.status, 'interrupted')
  assert.equal(stopped.batch.tickets.find(item => item.id === parser).status, 'interrupted')
  assert.deepEqual(stopped.batch.tickets.filter(item => item.status === 'integrated').map(item => item.commit).sort(),
    Object.values(held.batch.integrated).map(item => item.commit).sort())
  assert.equal(await approvalAnchor(), originalAnchor)

  await turn(commands.resume, 'Continuity receipt ')
  const batch = await eventually('batch to deliver after replaying the interrupted Ticket', async () => {
    const state = await batchState()
    assert.notEqual(state.status, 'blocked', state.error)
    return state.status === 'delivered' && state
  }, 120_000)
  await settle()
  const final = await probe('after final batch delivery', 'deepseek-v4-pro', /本地验收通过，发布仍待确认/)
  assert.equal(final.phase, '发布前验收')
  const attempts = (await ticketState(parser)).attempts
  assert.equal(attempts.length, 2)
  const retry = attempts[1]
  assert.equal(retry.base.commit, held.attempt.base.commit)
  assert.notEqual(retry.runId, held.attempt.runId)
  assert.ok(held.attempt.bots.implementer && held.attempt.sessions.implementer && held.attempt.worktree)
  assert.equal(retry.bots.implementer, held.attempt.bots.implementer)
  assert.equal(retry.sessions.implementer, held.attempt.sessions.implementer)
  assert.equal(retry.worktree, held.attempt.worktree)
  assert.equal(retry.config.implementer.model, flash)
  const resumeCall = (await modelCalls()).find(call => call.last?.includes('Engineering Implementer.')
    && call.last.includes(downstreamHoldNote) && call.last.includes('Continuing attempt 1'))
  assert.equal(resumeCall?.model, 'deepseek-flash')
  assert.deepEqual(retry.checks, { commands: 2, failedCommands: 1 })
  assert.deepEqual(retry.skills.map(({ role, name, result }) => [role, name, result]), [['implementer', 'tdd', 'loaded']])
  assert.equal(retry.skills[0].session, retry.sessions.implementer)
  assert.equal(final.batch.commit, batch.review.commit)
  assert.equal(final.ticket.candidate, format.candidate)
  assert.equal(git(repo, 'rev-parse', batch.branch), batch.review.commit)
  assert.ok(Object.values(batch.review.reviews).every(review => review.verdict === 'pass'))
  assert.equal(Object.values(batch.review.reviews).length, 2)
  const memberTests = await readFile(join(batch.review.evidence, 'members-verification.md'), 'utf8')
  assert.deepEqual([...memberTests.matchAll(/^(?:#|ℹ) pass (\d+)$/gm)].map(match => Number(match[1])), [2, 2, 3],
    'each green run keeps its real test count')
  assert.equal([...memberTests.matchAll(/^Verification evidence: 1 completed, 1 failed, 0 aborted, 0 unknown$/gm)].length, 3)
  assert.equal([...memberTests.matchAll(/\[status: failed \(exit 1\)\]$/gm)].length, 3)
  assert.equal([...memberTests.matchAll(/\[status: ok\]$/gm)].length, 3)
  assert.equal(batch.integration.commit, batch.review.commit)
  assert.ok(batch.integration.session)
  assert.equal(batch.integration.commands, 1)
  assert.equal(batch.integration.failed, 0)
  const integrationTests = await readFile(join(batch.review.evidence, 'integrated-verification.md'), 'utf8')
  assert.match(integrationTests, /^(?:#|ℹ) pass 7$/m)
  // The batch final review binds the batch and axis in each Bot's history, with the
  // Session the batch recorded; a batch round carries no invented attempt number.
  const batchRoster = await saved()
  for (const role of ['standards', 'spec']) {
    const botId = batch.bots?.[role]
    assert.ok(botId, `the batch records its ${role} Bot`)
    const task = (batchRoster.bots[botId].tasks ?? []).find(entry => entry.sessionId === batch.review.sessions[role])
    assert.ok(task, `batch ${role} Bot history keeps the review Session`)
    assert.equal(task.kind, 'batch')
    assert.equal(task.id, continuity.batch)
    assert.equal(task.role, role)
    assert.equal(task.attempt, undefined)
  }
  const batchReviewCalls = (await modelCalls()).filter(call => /Engineering (standards|spec) Reviewer\./.test(call.last ?? ''))
  assert.ok(batchReviewCalls.some(call => call.last.includes(`Candidate ${batch.review.commit}`)), 'the batch review Sessions loaded the real integrated SHA')
  console.log('PASS continuity reopened exact history, recovered the right attempt, and verified the new integrated SHA')

  return {
    mainIdentityPreserved: true, originalAnchor, stages,
    decision: { path: continuity.file, content: await readFile(join(repo, continuity.file), 'utf8') },
    formatter: { id: continuity.format, candidate: format.candidate, branch: format.branch,
      base: (await ticketState(continuity.format)).base.commit, checks: format.checks, reviews: format.reviews,
    },
    batch: { id: continuity.batch, branch: batch.branch, base: batch.base.commit, commit: batch.review.commit, reviews: batch.review.reviews,
      integration: { commit: batch.integration.commit, session: batch.integration.session, commands: batch.integration.commands },
      interrupted: { attempt: held.attempt.number, model: held.model, bot: held.attempt.bots.implementer,
        session: held.attempt.sessions.implementer, runId: held.attempt.runId },
      recovered: { attempt: retry.number, freshSession: false, sameWorktree: true, bot: retry.bots.implementer,
        session: retry.sessions.implementer, runId: retry.runId, model: resumeCall.model, commit: retry.candidate },
    },
  }
}
