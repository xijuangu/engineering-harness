import { randomUUID } from 'node:crypto'
import { textOf } from './text.js'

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

export function sessionRunner(rt) {
  const { ctx } = rt
  const allowedBySession = new Map()

  // An agent-local tool can remain visible after restrict() masks inherited tools.
  ctx.on('llm/stream', (options, next) => {
    const allowed = allowedBySession.get(options.sessionId)
    if (!allowed || !options.tools?.some(tool => !allowed.has(tool.name))) return next()
    return ctx.llm.stream({ ...options, tools: options.tools.filter(tool => allowed.has(tool.name)),
      ...(options.toolChoice?.type === 'tool' && !allowed.has(options.toolChoice.name) ? { toolChoice: undefined } : {}) })
  })

  return async function run({ cwd, title, route, prompt, tools = [], skill, record, signal }) {
    signal.throwIfAborted()
    const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset: 'standard' })
    const disposers = []
    let stopObserving
    let allowed
    let answer
    let failure
    try {
      await record(sessionId)
      signal.throwIfAborted()
      const agent = await rt.resolveAgent(sessionId)
      if (agent.session.header.cwd !== cwd) throw new Error('The task Session opened outside its assigned worktree.')
      await ctx.sessionTitle.rename(agent.session, title)
      await rt.selectSessionModel(sessionId, route)
      const hasSkill = ctx.tools.get('skill', agent) !== undefined
      allowed = new Set(tools.map(tool => tool.name))
      if (hasSkill) allowed.add('skill')
      allowedBySession.set(sessionId, allowed)
      try {
        disposers.push(agent.ctx.tools.restrict({ allow: hasSkill ? ['skill'] : [] }))
      } catch (error) {
        if (!hasSkill || !/unknown global tool "skill"/.test(error.message)) throw error
        disposers.push(agent.ctx.tools.restrict({ allow: [] }))
      }
      disposers.push(agent.ctx.tools.guard(exec => {
        if (!allowed.has(exec.name)) return 'This tool is unavailable in the engineering task Session.'
        if (exec.name === 'skill' && exec.arguments?.name !== skill) return `Only the ${skill} Skill is available in this role.`
        return undefined
      }))
      for (const definition of tools) disposers.push(agent.ctx.tools.register(definition))
      let reason
      stopObserving = ctx.on('session/event', (session, event) => {
        if (session.id === sessionId && event.type === 'turn/end') reason = event.data.reason
      })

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
    allowed?.clear()
    stopObserving?.()
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      await ctx.sessionController.cancel({ sessionId }).catch(() => {})
      if (failure) throw new AggregateError([failure, error], `${failure.message} Archiving also failed: ${error.message}`)
      throw error
    }
    for (const dispose of disposers.reverse()) dispose?.()
    allowedBySession.delete(sessionId)
    if (failure) throw failure
    return answer
  }
}
