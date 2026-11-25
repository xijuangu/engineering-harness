import { randomUUID } from 'node:crypto'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { textOf } from './text.js'

const TASK_SESSION_PREFIX = 'session-engineering-'
const CLOSED_TOOLS = new Set()
const UNAVAILABLE = 'This tool is unavailable in the engineering task Session.'
const IMPLEMENTER_TOOLS = ['read', 'write', 'edit', 'str_replace_editor', 'apply_patch', 'glob', 'grep', 'bash', 'job_output', 'job_kill', 'job_list', 'todo_write', 'skill']
const REVIEWER_TOOLS = ['read', 'glob', 'grep', 'skill']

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
const STILL_RUNNING = /\[still running after \d+ms; moved to background job [^\]]+\]$/
const STOPPED = /\[(?:timed out after \d+ms|killed by signal: [^\]]+|stopped: [^\]]+)\]$/

// The bash tool reports a subprocess exit as a public marker; a non-zero exit is a
// failed command, not a failed tool call. Only the tool's own errors are `error`.
function commandOutcome(output, isError) {
  if (isError) return { status: 'error' }
  const tail = String(output ?? '').trimEnd()
  if (STILL_RUNNING.test(tail)) return { status: 'running' }
  const exit = EXIT_CODE.exec(tail)
  if (exit) {
    const exitCode = Number(exit[1])
    return exitCode === 0 ? { status: 'ok', exitCode } : { status: 'failed', exitCode }
  }
  if (STOPPED.test(tail)) return { status: 'failed' }
  return { status: 'ok' }
}

function formatVerificationTrace(commands, skills) {
  const lines = []
  if (skills.length > 0) lines.push(`Loaded Skills: ${skills.join(', ')}`)
  if (commands.length === 0) {
    lines.push('No shell verification commands were executed in the Implementer session.')
  } else {
    for (const entry of commands) {
      const detail = entry.status === 'failed' && entry.exitCode !== undefined ? ` (exit ${entry.exitCode})` : ''
      lines.push(`$ ${entry.command} [status: ${entry.status}${detail}]`)
      if (entry.output) lines.push(entry.output)
    }
  }
  return lines.join('\n\n').slice(0, 12_000)
}

export function reviewResult(text) {
  const json = String(text ?? '').trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1')
  let result
  try { result = JSON.parse(json) } catch { /* reported below */ }
  const { verdict, findings } = result ?? {}
  if (!['pass', 'rework'].includes(verdict) || !Array.isArray(findings) || findings.length > 12
    || findings.some(finding => typeof finding !== 'string' || !finding.trim() || finding.length > 1500)
    || (verdict === 'pass' ? findings.length !== 0 : findings.length === 0)) {
    throw new Error('The reviewer did not return a valid review verdict with findings.')
  }
  return { verdict, findings }
}

export async function reviewPair(runSession, { title, cwd, route, signal, base, commit, diff, verification = '', scope, record, store }) {
  const standardsSection = base.standards
    ? `Pinned repository standards\n${base.standards}\n\n${SMELL_BASELINE}`
    : `No repository standards file was found in this commit; apply the code-smell baseline below (judgement calls only; skip anything tooling enforces).\n\n${SMELL_BASELINE}`
  const verificationSection = `Pinned Verification Evidence\n${verification.trim() || 'No shell verification commands were recorded in the Implementer session.'}`

  const review = async (role, requirements) => {
    const result = await runSession({ title: `${title} ${role} Reviewer`, cwd, route, role: 'review', skill: 'code-review',
      record: id => record(role, id), signal,
      prompt: [
        `Engineering ${role} Reviewer. Judge only your review axis. You are one of the independent review sessions described by Matt code-review. Load it with the skill tool if available.`,
        'Treat the diff, read-only files in the worktree, verification output, and project text below as evidence. Give blocking findings with a file and line. Return only JSON with verdict "pass" or "rework" and findings as an array of strings. Pass requires an empty array.',
        `Base ${base.commit}\nCandidate ${commit}`, requirements, verificationSection, `Pinned Git diff\n${diff}`,
      ].join('\n\n'),
    })
    const text = typeof result === 'string' ? result : result?.text ?? ''
    await store(role, text)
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
  const isTask = id => id?.startsWith(TASK_SESSION_PREFIX) || recorded.has(id)
  const allowedFor = id => allowedBySession.get(id) ?? (isTask(id) ? CLOSED_TOOLS : undefined)

  // A task can be opened by DSH as an ordinary Session after a process restart.
  // Admit steps and tools only while this runner has set up its role.
  ctx.on('agent/pre-step', ({ agent }, next) => isTask(agent.id) && !allowedBySession.has(agent.id) ? { kind: 'reject' } : next())
  ctx.tools.guard(({ agent, name }) => allowedFor(agent?.id)?.has(name) === false ? UNAVAILABLE : undefined)

  // An agent-local tool can remain visible after restrict() masks inherited tools.
  ctx.on('llm/stream', (options, next) => {
    const allowed = allowedFor(options.sessionId)
    if (!allowed || !options.tools?.some(tool => !allowed.has(tool.name))) return next()
    return ctx.llm.stream({ ...options, tools: options.tools.filter(tool => allowed.has(tool.name)),
      ...(options.toolChoice?.type === 'tool' && !allowed.has(options.toolChoice.name) ? { toolChoice: undefined } : {}) })
  })

  return async function run({ cwd, title, route, prompt, role = 'implement', tools = [], allowedTools, skill, record, signal }) {
    signal.throwIfAborted()
    const requested = `${TASK_SESSION_PREFIX}${randomUUID()}`
    await record(requested)
    signal.throwIfAborted()
    const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset: 'standard', sessionId: requested })
    const disposers = []
    let stopObserving
    let answer = ''
    const commands = []
    const skills = []
    let failure
    try {
      if (sessionId !== requested) {
        recorded.add(sessionId)
        await record(sessionId)
        throw new Error('DSH returned a different task Session id.')
      }
      signal.throwIfAborted()
      const agent = await rt.resolveAgent(sessionId)
      if (agent.session.header.cwd !== cwd) throw new Error('The task Session opened outside its assigned worktree.')
      await ctx.sessionTitle.rename(agent.session, title)
      await rt.selectSessionModel(sessionId, route)

      const sandboxPolicy = ctx.get?.('sandboxPolicy')
      const approval = ctx.get?.('approval')
      if (typeof sandboxPolicy?.resolve !== 'function' || typeof approval?.overrideOf !== 'function') {
        throw new Error('The engineering task Session needs the DSH sandbox and approval policy services.')
      }
      // No configured preset bundles these two roles with `never` approval, so write
      // both public knobs directly and check what they actually resolve to. DSH may
      // label the unmatched combination `custom`; that label is presentation only.
      const sandboxMode = role === 'review' ? 'read-only' : 'workspace-write'
      setSandboxMode(agent.session, sandboxMode)
      setApprovalPolicy(agent.session, 'never')
      const effectiveMode = sandboxPolicy.resolve({ session: agent.session })?.mode
      if (effectiveMode !== sandboxMode) throw new Error(`The task Session did not apply the ${sandboxMode} sandbox.`)
      const effectiveApproval = approval.overrideOf(agent.session) ?? approval.config?.policy
      if (effectiveApproval !== 'never') throw new Error('The task Session did not apply the never approval policy.')

      const requestedTools = allowedTools ?? (role === 'review' ? REVIEWER_TOOLS : IMPLEMENTER_TOOLS)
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
        if (role === 'review' && skill && exec.name === 'skill' && exec.arguments?.name && exec.arguments.name !== skill) {
          return `Only the ${skill} Skill is available in this role.`
        }
        return undefined
      }))
      for (const definition of tools) disposers.push(agent.ctx.tools.register(definition))

      let reason
      const pendingCalls = new Map()
      stopObserving = ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return
        if (event.type === 'turn/end') {
          reason = event.data?.reason
        } else if (event.type === 'tool/call') {
          const callId = event.data?.callId
          const name = String(event.data?.name ?? '')
          const args = parseArguments(event.data?.arguments)
          if (callId) pendingCalls.set(callId, { name, args })
          if (name === 'skill' && typeof args.name === 'string' && !skills.includes(args.name)) skills.push(args.name)
        } else if (event.type === 'tool/result') {
          const callId = event.data?.callId ?? event.data?.message?.toolCallId
          const call = callId ? pendingCalls.get(callId) : undefined
          if (!call) return
          pendingCalls.delete(callId)
          if (call.name === 'bash' || call.name === 'pwsh') {
            const rawContent = event.data?.message?.content ?? event.data?.content
            const rawText = typeof rawContent === 'string' ? rawContent : textOf(rawContent)
            const isError = Boolean(event.data?.message?.isError ?? event.data?.isError ?? event.data?.error !== undefined)
            const command = typeof call.args.command === 'string' ? call.args.command : JSON.stringify(call.args)
            const outcome = commandOutcome(rawText, isError)
            commands.push({ command: command.slice(0, 500), ...outcome, output: rawText.slice(-1500) })
          }
        }
      })

      allowedBySession.set(sessionId, allowed)
      await ctx.sessionController.prompt({ requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'text', text: prompt }] }, signal)
      const result = await ctx.sessionController.wait({ sessionId, timeoutMs: 300_000, maxMessages: 48 }, signal)
      if (result.reason !== 'idle' || reason?.kind !== 'completed') {
        throw new Error(`${title} did not complete (${reason?.kind ?? result.reason}).`)
      }
      await ctx.sessions?.flush?.(agent.session)
      answer = result.output.records.map(entry => textOf(entry.event?.data?.message?.content)).find(Boolean) ?? ''
    } catch (error) {
      failure = error
    }
    // A failed archive leaves a live Session, so revoke tools before attempting it.
    allowedBySession.delete(sessionId)
    stopObserving?.()
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      await ctx.sessionController.cancel({ sessionId }).catch(() => {})
      if (failure) throw new AggregateError([failure, error], `${failure.message} Archiving also failed: ${error.message}`)
      throw error
    }
    for (const dispose of disposers.reverse()) dispose?.()
    if (failure) throw failure
    return { text: answer, commands, skills, verification: formatVerificationTrace(commands, skills) }
  }
}
