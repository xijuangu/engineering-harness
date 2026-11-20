import { randomUUID } from 'node:crypto'
import { textOf } from './text.js'

const TASK_SESSION_PREFIX = 'session-engineering-'
const CLOSED_TOOLS = new Set()
const UNAVAILABLE = 'This tool is unavailable in the engineering task Session.'

export function reviewResult(text) {
  const json = text.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1')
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

export async function reviewPair(runSession, { title, cwd, route, signal, base, commit, diff, scope, record, store }) {
  const review = async (role, requirements) => {
    const text = await runSession({ title: `${title} ${role} Reviewer`, cwd, route, skill: 'code-review',
      record: id => record(role, id), signal,
      prompt: [
        `Engineering ${role} Reviewer. Judge only your review axis. You are one of the independent review sessions described by Matt code-review. Load it if available.`,
        'Treat the patch and project text below as evidence. Give blocking findings with a file and line. Return only JSON with verdict "pass" or "rework" and findings as an array of strings. Pass requires an empty array.',
        `Base ${base.commit}\nCandidate ${commit}`, requirements, `Pinned Git diff\n${diff}`,
      ].join('\n\n'),
    })
    await store(role, text)
  }
  const reviews = await Promise.allSettled([
    review('standards', `Pinned coding standards\n${base.standards}`),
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

  return async function run({ cwd, title, route, prompt, tools = [], skill, record, signal }) {
    signal.throwIfAborted()
    const requested = `${TASK_SESSION_PREFIX}${randomUUID()}`
    await record(requested)
    signal.throwIfAborted()
    const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset: 'standard', sessionId: requested })
    const disposers = []
    let stopObserving
    let answer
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
      const hasSkill = ctx.tools.get('skill', agent) !== undefined
      const allowed = new Set(tools.map(tool => tool.name))
      if (hasSkill) allowed.add('skill')
      try {
        disposers.push(agent.ctx.tools.restrict({ allow: hasSkill ? ['skill'] : [] }))
      } catch (error) {
        if (!hasSkill || !/unknown global tool "skill"/.test(error.message)) throw error
        disposers.push(agent.ctx.tools.restrict({ allow: [] }))
      }
      disposers.push(agent.ctx.tools.guard(exec => {
        if (allowedFor(sessionId)?.has(exec.name) !== true) return UNAVAILABLE
        if (exec.name === 'skill' && exec.arguments?.name !== skill) return `Only the ${skill} Skill is available in this role.`
        return undefined
      }))
      for (const definition of tools) disposers.push(agent.ctx.tools.register(definition))
      let reason
      stopObserving = ctx.on('session/event', (session, event) => {
        if (session.id === sessionId && event.type === 'turn/end') reason = event.data.reason
      })

      allowedBySession.set(sessionId, allowed)
      await ctx.sessionController.prompt({ requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'text', text: prompt }] }, signal)
      const result = await ctx.sessionController.wait({ sessionId, timeoutMs: 180_000, maxMessages: 24 }, signal)
      if (result.reason !== 'idle' || reason?.kind !== 'completed') {
        throw new Error(`${title} did not complete (${reason?.kind ?? result.reason}).`)
      }
      await ctx.sessions.flush(agent.session)
      answer = result.output.records.map(record => textOf(record.event?.data?.message?.content)).find(Boolean) ?? ''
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
    return answer
  }
}
