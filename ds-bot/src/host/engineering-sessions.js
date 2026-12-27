import { randomUUID } from 'node:crypto'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { rosterDigest } from './engineering-roster.js'
import { promptEvidence } from './engineering-state.js'
import { splitRef, textOf } from './text.js'

const TASK_SESSION_PREFIX = 'session-engineering-'
// Task Sessions a Bot keeps for reading after they settle; state.json is written
// whole on every save, so only the newest are kept.
const MAX_TASKS = 24
const CLOSED_TOOLS = new Set()
const UNAVAILABLE = 'This tool is unavailable in the engineering task Session.'
const IMPLEMENTER_TOOLS = ['read', 'write', 'edit', 'str_replace_editor', 'apply_patch', 'glob', 'grep', 'bash', 'job_output', 'job_kill', 'job_list', 'todo_write', 'skill']
const VERIFIER_TOOLS = ['read', 'glob', 'grep', 'bash', 'job_output', 'job_kill', 'job_list', 'skill']
const REVIEWER_TOOLS = ['read', 'glob', 'grep', 'skill']
const DEFAULT_HEARTBEAT_MS = 30_000
const MIN_HEARTBEAT_MS = 50
const ROLE_TOOLS = { implement: IMPLEMENTER_TOOLS, verify: VERIFIER_TOOLS, review: REVIEWER_TOOLS }
const FOLLOW_UP_TOOLS = Object.fromEntries(Object.entries(ROLE_TOOLS).map(([role, tools]) => [role, new Set(tools)]))

const SMELL_BASELINE = [
  'Code-smell baseline (Fowler, judgement calls only; skip anything tooling enforces; repository standards override this baseline):',
  '- Mysterious Name: name fails to reveal purpose or contents.',
  '- Duplicated Code: same logic shape repeated across hunks or files.',
  '- Feature Envy: method reaches into another object’s data more than its own.',
  '- Data Clumps: same fields or params keep travelling together.',
  '- Primitive Obsession: primitive standing in for a domain concept.',
  '- Repeated Switches: same switch/if-cascade repeated across sites.',
  '- Shotgun Surgery: one logical change forces scattered edits across many files.',
  '- Divergent Change: one module edited for unrelated reasons.',
  '- Speculative Generality: abstraction or hooks added for needs the spec does not have.',
  '- Message Chains: long a.b().c().d() navigation.',
  '- Middle Man: class or function that mostly delegates onward.',
  '- Refused Bequest: subclass or implementer ignoring most of what it inherits.',
].join('\n')

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try { return JSON.parse(raw) } catch { return {} }
}

const EXIT_CODE = /\[exit code: (\d+)\]$/
const MOVED_TO_BACKGROUND = /\[still running after \d+ms; moved to background job ([^\]]+)\]$/
const STARTED_BACKGROUND = /^started background job (\S+)$/
const JOB_STATUS = /\[status: (completed|failed|killed|running)(?:, ([^\]]+))?\]$/
const JOB_EXIT = /exit code: (\d+)/
const STOPPED = /\[(?:timed out after \d+ms|killed by signal: [^\]]+|stopped: [^\]]+)\]$/
const MAX_TRACE_CHARS = 12_000
const MAX_COMMAND_OUTPUT_CHARS = 800
const MISSING_RESULT = 'Its result was not collected before the attempt ended.'

// The bash tool reports a subprocess exit as a public marker; a non-zero exit is a
// failed command, not a failed tool call. Only the tool's own errors are `error`.
function commandOutcome(output, isError) {
  if (isError) return { status: 'error' }
  const tail = String(output ?? '').trimEnd()
  const started = STARTED_BACKGROUND.exec(tail)
  if (started) return { status: 'running', jobId: started[1] }
  const moved = MOVED_TO_BACKGROUND.exec(tail)
  if (moved) return { status: 'running', jobId: moved[1] }
  const exit = EXIT_CODE.exec(tail)
  if (exit) {
    const exitCode = Number(exit[1])
    return exitCode === 0 ? { status: 'ok', exitCode } : { status: 'failed', exitCode }
  }
  if (STOPPED.test(tail)) return { status: 'aborted' }
  return { status: 'ok' }
}

// A test piped to tail can fail while a trailing echo succeeds. Keep its
// self-reported exit separate from DSH's shell status and delivery decisions.
function reportedPipelineExit(command, output) {
  if (!command.includes('${PIPESTATUS[0]}')) return
  const match = /(?:^|\n)EXIT:\s*(\d{1,3})(?:\s*\[exit code: \d+\])?\s*$/.exec(output)
  if (match && Number(match[1]) <= 255) return Number(match[1])
}

// A background job settles with the job runtime's public status line. Its terminal
// result is only known when the Implementer reads it back.
function jobOutcome(output) {
  const tail = String(output ?? '').trimEnd()
  const match = JOB_STATUS.exec(tail)
  if (!match) return undefined
  if (match[1] === 'completed') {
    const exit = JOB_EXIT.exec(match[2] ?? '')
    if (!exit) return { status: 'ok' }
    const exitCode = Number(exit[1])
    return exitCode === 0 ? { status: 'ok', exitCode } : { status: 'failed', exitCode }
  }
  if (match[1] === 'killed') return { status: 'aborted' }
  if (match[1] === 'failed') return { status: 'error' }
  return { status: 'running' }
}

function verificationChecks(commands, skills) {
  return {
    commands: commands.length,
    failedCommands: commands.filter(entry => entry.status === 'failed' || entry.status === 'error').length,
    skills: [...skills],
  }
}

// A command still running when the Session ends has no observed result. A cancelled
// Session stops it, so that one is aborted; anything else is unknown, never passed.
function finalizeCommands(commands, endReason) {
  const counts = { ok: 0, failed: 0, aborted: 0, stopped: 0, unknown: 0 }
  for (const entry of commands) {
    if (entry.status === 'running') entry.status = endReason === 'cancelled' ? 'aborted' : 'unknown'
    if (entry.status === 'ok') counts.ok += 1
    else if (entry.status === 'failed' || entry.status === 'error') counts.failed += 1
    else if (entry.status === 'aborted') counts.aborted += 1
    else if (entry.status === 'stopped') counts.stopped += 1
    else counts.unknown += 1
  }
  return counts
}

function commandHeader(entry) {
  const detail = entry.status === 'failed' && entry.exitCode !== undefined ? ` (exit ${entry.exitCode})` : ''
  const job = entry.jobId ? ` (background job ${entry.jobId})` : ''
  if (entry.reportedPipelineExit !== undefined) {
    return `$ ${entry.command} [shell: ${entry.status}${detail}, first pipeline command reported exit ${entry.reportedPipelineExit}]`
  }
  return `$ ${entry.command} [status: ${entry.status}${detail}${job}]`
}

// Every command keeps its header in the receipt and verification.md. Captured
// output is shared out of the remaining room, so a long early command cannot
// push a later command's real status out of the summary.
function formatVerificationTrace(commands, skills, counts) {
  const head = []
  const names = [...new Set(skills.map(entry => entry.name))]
  const loaded = names.filter(name => skills.some(entry => entry.name === name && entry.result === 'loaded'))
  const unloaded = names.filter(name => !loaded.includes(name))
  if (loaded.length > 0) head.push(`Loaded Skill bodies: ${loaded.join(', ')}`)
  if (unloaded.length > 0) head.push(`Skill calls without a loaded body: ${unloaded.join(', ')}`)
  if (skills.length === 0) head.push('No Skill load was recorded in this run.')
  if (commands.length === 0) {
    head.push('No shell verification commands were executed in this run.')
    return head.join('\n\n')
  }
  const cleanup = counts.stopped > 0 ? `, ${counts.stopped} stopped by request` : ''
  head.push(`Verification evidence: ${counts.ok} completed, ${counts.failed} failed, ${counts.aborted} aborted, ${counts.unknown} unknown${cleanup}`)
  if (commands.some(entry => entry.reportedPipelineExit > 0)) {
    head.push('A pipeline reported a non-zero exit for its first command. Check its output separately from the shell status.')
  }
  const summary = head.join('\n\n')
  const headers = commands.map(commandHeader)
  const missing = commands.filter(entry => entry.status === 'unknown').length
  const reserved = summary.length + headers.join('\n').length
    + 2 * (commands.length + 1) + missing * (MISSING_RESULT.length + 1)
  const room = Math.max(0, MAX_TRACE_CHARS - reserved)
  const perCommand = Math.min(MAX_COMMAND_OUTPUT_CHARS, Math.floor(room / commands.length))
  if (perCommand < 40) return compactTrace(summary, headers)
  const blocks = [summary, ...commands.map((entry, index) => {
    const lines = [headers[index]]
    const output = String(entry.output ?? '')
    if (output) lines.push(output.length > perCommand ? `…${output.slice(-perCommand)}` : output)
    if (entry.status === 'unknown') lines.push(MISSING_RESULT)
    return lines.join('\n')
  })]
  return blocks.join('\n\n')
}

// A pathological trace keeps the newest headers, which are the likely unfinished
// checks, and counts the rest; verification.json holds every command record.
function compactTrace(summary, headers) {
  const keep = []
  let used = summary.length
  for (let index = headers.length - 1; index >= 0; index -= 1) {
    if (keep.length > 0 && used + headers[index].length + 2 > MAX_TRACE_CHARS - 200) break
    keep.unshift(headers[index])
    used += headers[index].length + 2
  }
  const omitted = headers.length - keep.length
  const note = `${omitted} earlier command record${omitted === 1 ? '' : 's'} are in verification.json.`
  return [summary, ...(omitted > 0 ? [note] : []), ...keep].join('\n\n')
}

// Machine-readable verification evidence: every command keeps its index, real
// status and known exit code even when the receipt only carries an excerpt.
export function verificationRecord(commands, skills) {
  const counts = { ok: 0, failed: 0, aborted: 0, stopped: 0, unknown: 0 }
  const records = commands.map((entry, index) => {
    const bucket = entry.status === 'error' ? 'failed' : entry.status
    if (bucket in counts) counts[bucket] += 1
    else counts.unknown += 1
    return {
      index: index + 1,
      command: entry.command,
      status: entry.status,
      ...(entry.exitCode === undefined ? {} : { exitCode: entry.exitCode }),
      ...(entry.reportedPipelineExit === undefined ? {} : { reportedPipelineExit: entry.reportedPipelineExit }),
      ...(entry.jobId ? { jobId: entry.jobId } : {}),
      ...(entry.output ? { output: entry.output } : {}),
      ...(entry.status === 'unknown' ? { note: MISSING_RESULT } : {}),
    }
  })
  if (counts.stopped === 0) delete counts.stopped
  return { counts, skills: [...skills], commands: records }
}

function positive(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function sessionFailure(message, endReason, cause) {
  const error = cause ? new Error(message, { cause }) : new Error(message)
  error.endReason = endReason
  return error
}

export function reviewResult(text) {
  const json = String(text ?? '').trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1')
  let result
  try { result = JSON.parse(json) } catch { /* reported below */ }
  const { verdict, findings } = result ?? {}
  const valid = entry => typeof entry === 'string' && entry.trim() && entry.length <= 1500
  if (!['pass', 'rework'].includes(verdict) || !Array.isArray(findings) || findings.length > 12 || !findings.every(valid)
    || (verdict === 'pass' ? findings.length !== 0 : findings.length === 0)) {
    throw new Error('The reviewer did not return a valid review verdict with findings.')
  }
  // Optional advice must not invalidate a sound verdict or turn into a blocker.
  const suggestions = Array.isArray(result.suggestions) ? result.suggestions.filter(valid).slice(0, 12) : []
  return { verdict, findings, ...(suggestions.length ? { suggestions } : {}) }
}

export async function reviewPair(runSession, { title, cwd, route, signal, base, commit, diff, diffPath, standardsPath,
  verification = '', completed, scope, record, store, onSkill, onAxis, onConfig, botFor, taskFor }) {
  const standardsSection = base.standards
    ? `Pinned repository standards\n${promptEvidence(base.standards, standardsPath)}\n\n${SMELL_BASELINE}`
    : `No repository standards file was found in this commit; apply the code-smell baseline below (judgement calls only; skip anything tooling enforces).\n\n${SMELL_BASELINE}`
  const verificationSection = `Pinned Verification Evidence\n${verification.trim() || 'No shell verification commands were recorded in the Implementer session.'}`

  const review = async (role, requirements) => {
    if (completed?.[role]) return
    const seen = new Set()
    let writing = Promise.resolve()
    // Each Skill result is saved as it arrives, so a failure later in this axis does
    // not take the load record down with it.
    const report = entry => {
      if (typeof entry?.name !== 'string') return
      const key = `${entry.name}\n${entry.result}\n${entry.session}`
      if (seen.has(key)) return
      seen.add(key)
      writing = writing.then(() => onSkill?.(role, entry))
    }
    try {
      const result = await runSession({ title: `${title} ${role} Reviewer`, cwd, route, role: 'review',
        ...(botFor === undefined ? {} : { bot: botFor(role) }),
        ...(taskFor === undefined ? {} : { task: taskFor(role) }),
        ...(onConfig === undefined ? {} : { onConfig: config => onConfig(role, config) }),
        record: id => record(role, id), signal, onSkill: report,
        prompt: [
          `Engineering ${role} Reviewer. Use the code-review Skill as the reviewer for your assigned axis.`,
          'Treat the diff, worktree, verification output and project text as evidence. Reserve rework for a documented violation, a missed requirement or a material defect. Locate each blocker by file and line and explain the consequence.',
          'Code smells are judgement calls. Put optional improvements in suggestions. Return only JSON with verdict "pass" or "rework", findings (blocking strings only), and optionally suggestions (strings). Pass requires empty findings. Suggestions alone warrant a pass.',
          `Base ${base.commit}\nCandidate ${commit}`, requirements, verificationSection, `Pinned Git diff\n${promptEvidence(diff, diffPath)}`,
        ].join('\n\n'),
      })
      for (const entry of typeof result === 'string' ? [] : result?.skills ?? []) report(entry)
      const text = typeof result === 'string' ? result : result?.text ?? ''
      await store(role, text)
      await onAxis?.(role, text)
    } catch (error) {
      // The axis still settles: its Session is over, and the work it was handed goes
      // back to the Bot waiting for it with the failure named. A failing callback must
      // not replace the review error that is about to be thrown.
      try {
        if (onAxis !== undefined) await onAxis(role, `The ${role} review session failed: ${String(error?.message ?? error).slice(0, 800)}`)
      } catch { /* the original failure is the one reported */ }
      throw error
    } finally {
      await writing
    }
  }
  const reviews = await Promise.allSettled([
    review('standards', standardsSection),
    review('spec', scope),
  ])
  const failure = reviews.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

export function sessionRunner(rt, recorded = new Set()) {
  const { ctx } = rt
  const allowedBySession = new Map()
  const taskCancels = new Map()
  const openedTasks = new Set()
  const isTask = id => id?.startsWith(TASK_SESSION_PREFIX) || recorded.has(id) || rt.taskOf?.(id) !== undefined
  const followUpRole = id => {
    const task = rt.taskOf?.(id)?.task
    if (!task || task.status === 'running' || taskCancels.has(id)) return undefined
    if (['implement', 'implementer'].includes(task.role)) return 'implement'
    if (['verify', 'verifier', 'merger'].includes(task.role)) return 'verify'
    return 'review'
  }
  const allowedFor = id => allowedBySession.get(id)?.tools ?? (isTask(id) ? FOLLOW_UP_TOOLS[followUpRole(id)] ?? CLOSED_TOOLS : undefined)

  function applyTaskPolicy(agent, role, initialize = false) {
    const sandboxPolicy = ctx.get?.('sandboxPolicy')
    const approval = ctx.get?.('approval')
    if (typeof sandboxPolicy?.resolve !== 'function' || typeof approval?.overrideOf !== 'function') {
      throw new Error('The engineering task Session needs the DSH sandbox and approval policy services.')
    }
    const mode = role === 'review' ? 'read-only' : 'workspace-write'
    if (initialize || sandboxPolicy.resolve({ session: agent.session })?.mode !== mode) setSandboxMode(agent.session, mode)
    if (initialize || (approval.overrideOf(agent.session) ?? approval.config?.policy) !== 'never') setApprovalPolicy(agent.session, 'never')
    const effectiveMode = sandboxPolicy.resolve({ session: agent.session })?.mode
    if (effectiveMode !== mode) throw new Error(`The task Session did not apply the ${mode} sandbox.`)
    const effectiveApproval = approval.overrideOf(agent.session) ?? approval.config?.policy
    if (effectiveApproval !== 'never') throw new Error('The task Session did not apply the never approval policy.')
    return { effectiveMode, effectiveApproval }
  }

  // Follow-up messages use DSH's normal conversation loop, with the task's role
  // boundary. An old run's handoff and verdict tools belong only to that run.
  ctx.on('agent/pre-step', ({ agent }, next) => {
    if (!isTask(agent.id)) return next()
    const role = allowedBySession.get(agent.id)?.role ?? followUpRole(agent.id)
    if (role === undefined || rt.readOnly?.() !== undefined) return { kind: 'reject' }
    try { applyTaskPolicy(agent, role) } catch (error) {
      rt.warn?.('engineering: could not apply task permissions: %s', error.message)
      return { kind: 'reject' }
    }
    return next()
  })
  ctx.tools.guard(({ agent, name }) => allowedFor(agent?.id)?.has(name) === false ? UNAVAILABLE : undefined)

  // An agent-local tool can remain visible after restrict() masks inherited tools.
  ctx.on('llm/stream', (options, next) => {
    const allowed = allowedFor(options.sessionId)
    if (!allowed || !options.tools?.some(tool => !allowed.has(tool.name))) return next()
    return ctx.llm.stream({ ...options, tools: options.tools.filter(tool => allowed.has(tool.name)),
      ...(options.toolChoice?.type === 'tool' && !allowed.has(options.toolChoice.name) ? { toolChoice: undefined } : {}) })
  })

  // A task Session belongs to a Bot: it renders the Bot's identity, role description
  // and tools, and runs on the Bot's model, but it is no part of the Bot's long-lived
  // chat. It stays in the Bot's task list, so the user can read it again later.
  async function botRoute(bot) {
    const ref = await rt.desiredModel?.(bot)
    if (ref === undefined) throw new Error(`${bot.name} has no model to run this task on. Set one in its Bot settings.`)
    const effort = await rt.desiredEffort?.(bot, ref)
    const split = splitRef(ref)
    if (split === undefined) throw new Error(`${bot.name} runs on ${ref}, which is not a model route.`)
    return { ...split, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  }

  function checkResume(botId, task, cwd) {
    const { sessionId } = task.resume
    const entry = rt.taskOf(sessionId)
    const old = entry?.task
    if (!old || entry.botId !== botId || old.owner !== task.owner || old.kind !== task.kind ||
        old.id !== task.id || old.role !== task.role || old.attempt !== task.resume.attempt || old.cwd !== cwd) {
      throw new Error('The saved Session no longer belongs to this Bot, Ticket, attempt and worktree.')
    }
    if (taskCancels.has(sessionId) || rt.live?.get(sessionId)?.turn !== undefined) {
      throw new Error('The saved task Session is busy. Wait for its current turn to finish.')
    }
  }

  async function startTask({ bot, task, title, cwd, route, role, controller }) {
    if (typeof rt.createSession !== 'function' || typeof rt.taskOwners?.set !== 'function') {
      throw new Error('This Host cannot open an engineering task Session for a Bot.')
    }
    const selected = route ?? await botRoute(bot)
    const resume = task?.resume
    let sessionId
    if (resume) {
      sessionId = resume.sessionId
      checkResume(bot.id, task, cwd)
      await ctx.workspaceRegistry.unarchiveSession(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      if (agent.session.header.cwd !== cwd || agent.status !== 'idle') {
        throw new Error('The saved task Session must be idle in its original worktree.')
      }
    } else {
      sessionId = await rt.createSession(title, { dir: cwd })
    }
    await rt.selectSessionModel(sessionId, selected)
    const record = { sessionId, title, kind: task?.kind ?? 'task', id: task?.id, attempt: task?.attempt,
      role: task?.role ?? role, ...(task?.work === undefined ? {} : { work: task.work }),
      ...(task?.owner === undefined ? {} : { owner: task.owner }),
      cwd, status: 'running', startedAt: Date.now(), model: `${selected.provider}/${selected.model}` }
    // One conversation in the sidebar. Each run keeps its own receipt and checks on the Ticket.
    const priorTasks = bot.tasks
    const priorOwner = rt.taskOwners.get(sessionId)
    bot.tasks = [record, ...(priorTasks ?? []).filter(item => item.sessionId !== sessionId)].slice(0, MAX_TASKS)
    rt.taskOwners.set(sessionId, { botId: bot.id, task: record })
    taskCancels.set(sessionId, controller)
    try {
      await rt.save()
    } catch (error) {
      taskCancels.delete(sessionId)
      bot.tasks = priorTasks
      if (priorOwner) rt.taskOwners.set(sessionId, priorOwner)
      else rt.taskOwners.delete(sessionId)
      throw error
    }
    return { sessionId, record }
  }

  async function finishTask(bot, sessionId, status) {
    const record = (bot?.tasks ?? []).find(entry => entry.sessionId === sessionId)
    if (record === undefined) return
    record.status = status
    record.settledAt = Date.now()
    await rt.save().catch(() => {})
  }

  async function run({ cwd, title, route, prompt, role = 'implement', tools = [], allowedTools, record, signal: parentSignal,
    budgetMs, heartbeatMs, onProgress, onSkill, bot, task, onConfig }) {
    const controller = bot === undefined ? undefined : new AbortController()
    const signal = controller === undefined ? parentSignal : AbortSignal.any([parentSignal, controller.signal])
    signal.throwIfAborted()
    let requested = bot === undefined ? `${TASK_SESSION_PREFIX}${randomUUID()}` : undefined
    if (bot === undefined) await record(requested)
    signal.throwIfAborted()
    let sessionId
    let agent
    let taskRecord
    if (bot === undefined) {
      ({ sessionId } = await ctx.sessionController.create({ cwd, agentPreset: 'standard', sessionId: requested }))
    } else {
      ({ sessionId, record: taskRecord } = await startTask({ bot, task, title, cwd, role, controller }))
      requested = sessionId
    }
    if (role !== 'review') {
      prompt += '\n\nRun checks directly to preserve the exit status. If you need a Bash pipeline, use pipefail. A trailing echo can mask failures.'
    }
    const disposers = []
    let stopObserving
    let answer
    const commands = []
    const skills = []
    const startedAt = Date.now()
    let lastEventAt = startedAt
    const budget = positive(budgetMs)
    const heartbeat = Math.max(MIN_HEARTBEAT_MS, positive(heartbeatMs, DEFAULT_HEARTBEAT_MS))
    let failure
    try {
      if (bot !== undefined) await record(sessionId)
      if (bot === undefined && sessionId !== requested) {
        recorded.add(sessionId)
        await record(sessionId)
        throw new Error('DSH returned a different task Session id.')
      }
      signal.throwIfAborted()
      agent = await rt.resolveAgent(sessionId)
      if (agent.session.header.cwd !== cwd) throw new Error('The task Session opened outside its assigned worktree.')
      await ctx.sessionTitle.rename(agent.session, title)
      if (bot === undefined) await rt.selectSessionModel(sessionId, route)

      const { effectiveMode, effectiveApproval } = applyTaskPolicy(agent, role, true)

      const requestedTools = allowedTools ?? ROLE_TOOLS[role] ?? IMPLEMENTER_TOOLS
      const registeredTools = requestedTools.filter(name => ctx.tools.get(name, agent) !== undefined)
      const allowed = new Set([...registeredTools, ...tools.map(tool => tool.name)])
      try {
        disposers.push(agent.ctx.tools.restrict({ allow: registeredTools }))
      } catch (error) {
        if (!/unknown global tool/.test(error.message)) throw error
        disposers.push(agent.ctx.tools.restrict({ allow: [] }))
      }
      disposers.push(agent.ctx.tools.guard(exec => {
        if (allowedFor(sessionId)?.has(exec.name) !== true) return UNAVAILABLE
        return undefined
      }))
      for (const definition of tools) disposers.push(agent.ctx.tools.register(definition))

      // What this Session really runs as: the Bot and its role description, the model
      // route, the worktree, the sandbox and approval it got, and the tools it was
      // allowed. Recorded twice — the intent before the turn and what DSH actually
      // used after it — so a run can be checked against what the user configured.
      const taskConfig = (model) => ({
        ...(bot === undefined ? {} : { bot: bot.id, botName: bot.name, botRole: bot.role ?? null,
          instructions: rosterDigest(bot.instructions) }),
        model: model ?? taskRecord?.model, cwd, role, sandbox: effectiveMode, approval: effectiveApproval,
        tools: [...allowed].sort(), prompt: rosterDigest(prompt), at: Date.now(),
      })
      await onConfig?.(taskConfig())

      let reason
      const pendingCalls = new Map()
      const jobs = new Map()
      const rawTextOf = event => {
        const content = event.data?.message?.content ?? event.data?.content
        return typeof content === 'string' ? content : textOf(content)
      }
      stopObserving = ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return
        lastEventAt = Date.now()
        if (event.type === 'turn/end') {
          reason = event.data?.reason
        } else if (event.type === 'assistant/message') {
          // A reopened conversation may have older assistant replies in its wait snapshot.
          answer = rawTextOf(event)
        } else if (event.type === 'tool/call') {
          const callId = event.data?.callId
          const name = String(event.data?.name ?? '')
          const args = parseArguments(event.data?.arguments)
          const call = { name, args }
          if (name === 'bash' || name === 'pwsh') {
            const command = typeof args.command === 'string' ? args.command : JSON.stringify(args)
            call.entry = { command: command.slice(0, 500), status: 'running', startedAt: Date.now() }
            commands.push(call.entry)
          }
          if (callId) pendingCalls.set(callId, call)
        } else if (event.type === 'tool/result') {
          const callId = event.data?.callId ?? event.data?.message?.toolCallId
          const call = callId ? pendingCalls.get(callId) : undefined
          if (!call) return
          pendingCalls.delete(callId)
          const rawText = rawTextOf(event)
          const isError = Boolean(event.data?.message?.isError ?? event.data?.isError ?? event.data?.error !== undefined)
          if (call.name === 'skill' && typeof call.args.name === 'string') {
            // DSH renders a loaded skill as `<skill_content name="…">`; tool/result
            // exposes that rendered message rather than the tool's structured output.
            const loaded = !isError && rawText.includes(`<skill_content name="${call.args.name}">`)
            const entry = { name: call.args.name, result: loaded ? 'loaded' : 'failed', session: sessionId }
            skills.push(entry)
            onSkill?.(entry)
          } else if (call.entry) {
            Object.assign(call.entry, commandOutcome(rawText, isError))
            call.entry.output = rawText.slice(-1500)
            const reported = reportedPipelineExit(call.entry.command, rawText)
            if (reported !== undefined) call.entry.reportedPipelineExit = reported
            if (call.entry.jobId) jobs.set(call.entry.jobId, call.entry)
          } else if ((call.name === 'job_output' || call.name === 'job_kill') && typeof call.args.job_id === 'string') {
            const entry = jobs.get(call.args.job_id)
            if (!entry) return
            const outcome = jobOutcome(rawText)
            // A deliberate stop closes a server or GUI smoke process without certifying it passed.
            if (call.name === 'job_kill' && !isError && rawText.trim().startsWith('requested cancellation of job') && entry.status === 'running') {
              entry.status = 'stopped'
            } else if (outcome && !(entry.status === 'stopped' && ['running', 'aborted'].includes(outcome.status))) {
              Object.assign(entry, outcome)
            }
            const body = rawText.replace(JOB_STATUS, '').trimEnd()
            if (body) entry.output = `${entry.output ? `${entry.output}\n` : ''}${body}`.slice(-1500)
            if (entry.status !== 'running') entry.finishedAt = Date.now()
          }
        }
      })

      allowedBySession.set(sessionId, { role, tools: allowed })
      await ctx.sessionController.prompt({ requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'text', text: prompt }] }, signal)
      let result
      // Wait slices report progress. Only a configured budget sets a deadline.
      for (;;) {
        signal.throwIfAborted()
        const remaining = budget === undefined ? heartbeat : budget - (Date.now() - startedAt)
        if (remaining <= 0) {
          throw sessionFailure(`${title} reached its ${budget}ms run budget before completing.`, 'timeout')
        }
        result = await ctx.sessionController.wait({ sessionId, timeoutMs: Math.min(heartbeat, remaining), maxMessages: 48 }, signal)
        if (result.reason !== 'timeout') break
        await onProgress?.({ phase: 'running', budgetMs: budget, elapsedMs: Date.now() - startedAt,
          updatedAt: Date.now(), lastEventAt, ...verificationChecks(commands, skills) })
      }
      signal.throwIfAborted()
      if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') {
        throw sessionFailure('The attempt was cancelled from its task conversation.', 'cancelled')
      }
      if (result.reason !== 'idle' || reason?.kind !== 'completed') {
        throw sessionFailure(`${title} did not complete (${reason?.kind ?? result.reason}).`, 'failed')
      }
      await ctx.sessions?.flush?.(agent.session)
      signal.throwIfAborted()
      answer ??= (result.output?.records ?? []).map(entry => textOf(entry.event?.data?.message?.content)).find(Boolean) ?? ''
    } catch (error) {
      failure = error
    }
    const endReason = failure ? (failure.endReason ?? (signal.aborted ? 'cancelled' : 'failed')) : 'completed'
    const counts = finalizeCommands(commands, endReason)
    const verification = formatVerificationTrace(commands, skills, counts)
    if (bot !== undefined) {
      // The last request's own config is what the model route really was.
      const header = agent?.session?.requestHeader?.()?.config
      const used = header?.provider && header?.model ? `${header.provider}/${header.model}` : undefined
      try {
        if (used !== undefined) {
          await onConfig?.({ model: used, role })
          if (taskRecord !== undefined) taskRecord.model = used
        }
        await finishTask(bot, sessionId, endReason === 'completed' ? 'completed' : endReason === 'cancelled' ? 'cancelled' : 'failed')
      } catch (error) {
        rt.warn('engineering: the task record of %s was not kept: %s', sessionId, error)
      }
    }
    if (failure) {
      if (!failure.endReason) {
        failure = sessionFailure(endReason === 'cancelled' ? 'The attempt was cancelled before it completed.' : failure.message,
          endReason, failure)
      }
      failure.evidence = { commands, skills, verification, durationMs: Date.now() - startedAt, budgetMs: budget }
    }
    // An opened conversation must stay visible as the formal run settles. Other
    // tasks still go to the archive and return when the user opens them.
    const keepOpen = openedTasks.delete(sessionId)
    taskCancels.delete(sessionId)
    allowedBySession.delete(sessionId)
    stopObserving?.()
    try {
      if (!keepOpen) await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
      else if (failure) await ctx.sessionController.cancel({ sessionId })
    } catch (error) {
      if (!keepOpen) await ctx.sessionController.cancel({ sessionId }).catch(() => {})
      if (failure) {
        const action = keepOpen ? 'Stopping the Session' : 'Archiving'
        const aggregate = new AggregateError([failure, error], `${failure.message} ${action} also failed: ${error.message}`)
        aggregate.endReason = failure.endReason
        aggregate.evidence = failure.evidence
        throw aggregate
      }
      throw error
    }
    for (const dispose of disposers.reverse()) dispose?.()
    if (failure) throw failure
    return { text: answer, commands, skills, verification, endReason, durationMs: Date.now() - startedAt, budgetMs: budget }
  }
  run.checkResume = checkResume
  run.openTask = async sessionId => {
    if (taskCancels.has(sessionId)) openedTasks.add(sessionId)
    // DSH queues this behind an archive in flight and does nothing for a live Session.
    await ctx.workspaceRegistry?.unarchiveSession?.(sessionId)
  }
  run.cancelTask = sessionId => {
    const controller = taskCancels.get(sessionId)
    if (controller === undefined || controller.signal.aborted) return false
    controller.abort()
    return true
  }
  return run
}
