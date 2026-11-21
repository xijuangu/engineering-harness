import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { reviewPair, reviewResult } from './engineering-sessions.js'
import { atomicWrite, inOrder, readState, requiredText, storedIds, textParam, ticketId } from './engineering-state.js'
import { advanceIntegration, createIntegration, inspectIntegration, integrationTip, isAncestor,
  projectBase, removeTicketCheckout, runNodeTests, testText } from './engineering-worktree.js'
import { output } from './tools.js'

function fileScope(files, configured, key) {
  const scope = files ?? configured
  if (!Array.isArray(scope) || scope.length === 0 || new Set(scope).size !== scope.length
      || scope.some(file => !configured?.includes(file))) {
    throw new Error(`Each Ticket must use distinct files from the configured ${key}.`)
  }
  return [...scope]
}

export function approvedTickets(input, project) {
  if (!Array.isArray(input) || !input.length) throw new Error('Approve at least one Ticket for this Spec.')
  const ids = new Set()
  const tickets = input.map(ticket => {
    const { id, blockedBy = [], review = false } = ticket ?? {}
    if (typeof id !== 'string' || !ticketId.test(id)) throw new Error('Use lowercase Ticket slugs of at most 40 characters.')
    if (ids.has(id)) throw new Error(`Duplicate Ticket id ${id}.`)
    ids.add(id)
    if (!Array.isArray(blockedBy) || new Set(blockedBy).size !== blockedBy.length) throw new Error(`Invalid dependencies for ${id}.`)
    if (typeof review !== 'boolean') throw new Error(`Invalid review option for ${id}.`)
    return { id, ticket: requiredText(ticket.ticket, 'Ticket'), blockedBy: [...blockedBy], review,
      sourceFiles: fileScope(ticket.sourceFiles, project.sourceFiles, 'sourceFiles'),
      testFiles: fileScope(ticket.testFiles, project.testFiles, 'testFiles') }
  })
  for (const ticket of tickets) {
    const missing = ticket.blockedBy.find(id => !ids.has(id))
    if (missing !== undefined) throw new Error(`Unknown dependency ${missing} for ${ticket.id}.`)
  }
  const unblocked = new Set()
  while (unblocked.size < tickets.length) {
    const next = tickets.filter(ticket => !unblocked.has(ticket.id) && ticket.blockedBy.every(id => unblocked.has(id)))
    if (!next.length) throw new Error('Ticket dependencies contain a cycle.')
    for (const ticket of next) unblocked.add(ticket.id)
  }
  return tickets
}

export async function reconcileIntegration(batch, tip, includes) {
  const pending = batch.pending
  if (pending === undefined) return false
  if (tip && await includes(pending.commit, tip)) {
    batch.integrated[pending.id] = pending
    delete batch.failures[pending.id]
  }
  delete batch.pending
  return true
}

const errorText = error => String(error.message ?? error).slice(0, 1500)
const byTicket = entries => Object.assign(Object.create(null), entries)
const REWORK_REQUIRED = 'Final review requested changes. Rework the relevant Ticket using its current attempt.'
const reviewRejected = review => ['standards', 'spec'].some(role => review?.reviews?.[role]?.verdict === 'rework')

function blockForReview(batch) {
  batch.status = 'blocked'
  batch.stage = 'review'
  batch.error = REWORK_REQUIRED
}

const memberSchema = {
  type: 'object', additionalProperties: false,
  properties: { id: { type: 'string', required: true }, ticket: { type: 'string', required: true },
    blockedBy: { type: 'array', items: { type: 'string' } },
    sourceFiles: { type: 'array', items: { type: 'string' } }, testFiles: { type: 'array', items: { type: 'string' } },
    review: { type: 'boolean', description: 'Require separate dual-axis review for this high-risk Ticket.' } },
}

export function installSpec(rt, { project, root, ownerOf, routeOf, checkWrite, admit, find, readMember, beginMember, archiveSessions, runSession }) {
  const { ctx } = rt
  const directory = join(root, '.specs')
  const pathOf = (id, name) => join(directory, id, name)
  async function load(id) {
    const state = await readState(join(directory, id))
    return state && { ...state, integrated: byTicket(state.integrated), failures: byTicket(state.failures) }
  }
  const active = new Map()
  const commands = new Map()
  let closing = false

  async function save(batch) {
    checkWrite()
    await atomicWrite(pathOf(batch.id, 'state.json'), `${JSON.stringify(batch, null, 2)}\n`)
  }

  async function manifests() {
    const records = await Promise.all((await storedIds(directory)).map(load))
    return records.filter(Boolean)
  }

  const reserved = async id => (await manifests()).some(batch => batch.tickets.some(member => member.id === id))
  async function overview(owner) {
    const summaries = await Promise.all((await storedIds(directory)).map(id => inOrder(commands, id, async () => {
      const wasActive = active.has(id)
      const batch = await load(id)
      if (batch?.owner !== owner || batch.project.repo !== project.repo) return
      if (!wasActive) await recover(batch)
      return { id, status: batch.status, stage: batch.stage }
    })))
    return summaries.filter(Boolean)
  }

  async function records(batch, reconcile = false) {
    return new Map(await Promise.all(batch.tickets.map(async ({ id }) => [id, await readMember(batch, id, reconcile)])))
  }

  const tipOf = (batch, signal) => integrationTip(batch.base.repo, batch.branch, signal)
  const includes = (batch, signal) => (before, after) => isAncestor(batch.base.repo, before, after, signal)

  async function report(batch) {
    const current = await records(batch)
    return JSON.stringify({ id: batch.id, status: batch.status, stage: batch.stage, branch: batch.branch, base: batch.base.commit,
      tip: await tipOf(batch), commit: batch.status === 'delivered' ? batch.review?.commit : undefined,
      error: batch.error, reviews: batch.review?.reviews, evidence: join(directory, batch.id),
      tickets: batch.tickets.map(({ id, blockedBy }) => {
        const attempt = current.get(id)?.attempts.at(-1)
        const integrated = batch.integrated[id]
        const failure = batch.failures[id]
        const waitingFor = blockedBy.filter(dependency => !batch.integrated[dependency])
        return { id, attempt: attempt?.number, candidate: attempt?.candidate, commit: integrated?.commit, waitingFor,
          status: integrated ? 'integrated' : failure ? 'blocked' : attempt?.status ?? (waitingFor.length ? 'waiting' : 'queued'),
          error: failure?.error ?? attempt?.error }
      }),
    })
  }

  async function recover(batch) {
    if (closing || active.has(batch.id) || rt.readOnly() !== undefined || !rt.ownsHomeLock()) return
    const abandoned = batch.status === 'running'
    const rejected = batch.status !== 'delivered' && reviewRejected(batch.review)
    const tip = batch.pending || rejected ? await tipOf(batch) : undefined
    const reconciled = batch.pending && await reconcileIntegration(batch, tip, includes(batch))
    const needsRework = rejected && tip !== undefined && tip === batch.review.commit
    const blockChanged = needsRework && (batch.status !== 'blocked' || batch.stage !== 'review' || batch.error !== REWORK_REQUIRED)
    if (blockChanged) {
      blockForReview(batch)
    } else if (abandoned) {
      batch.status = 'interrupted'
      batch.error = 'The previous Host stopped before settling this batch. Use resume to continue from recorded evidence.'
    }
    if (blockChanged || abandoned || reconciled) await save(batch)
    if (abandoned) {
      await records(batch, true)
      await archiveSessions(batch.review?.sessions)
    }
    return needsRework
  }

  async function integrate(batch, member, attempt, signal) {
    const { id } = member
    if (!attempt.candidate || attempt.checks.baseline !== 0 || attempt.checks.red !== 1 || attempt.checks.green !== 0) {
      throw new Error('Integration requires a candidate with verified Ticket tests.')
    }
    const evidence = name => pathOf(batch.id, `integration-${id}-${attempt.number}-${name}`)
    for (;;) {
      signal.throwIfAborted()
      const tip = await tipOf(batch, signal)
      if (!tip || !await includes(batch, signal)(batch.base.commit, tip)) throw new Error('The integration branch lost its approved base.')
      const commit = await inspectIntegration(batch.project, batch.base, { tip, candidate: attempt.candidate, signal }, async ({ path, commit }) => {
        const checks = await runNodeTests(ctx, path, batch.project.testFiles, signal)
        await atomicWrite(evidence(`${commit}.txt`), testText(checks))
        if (!checks.passed) throw new Error(`Integration tests failed for Ticket ${id}.`)
        return commit
      })
      batch.pending = { id, attempt: attempt.number, candidate: attempt.candidate, commit }
      await save(batch)
      signal.throwIfAborted()
      checkWrite()
      await advanceIntegration(batch.base.repo, batch.branch, tip, commit, signal)
      await reconcileIntegration(batch, await tipOf(batch, signal), includes(batch, signal))
      await save(batch)
      if (batch.integrated[id]) return
    }
  }

  async function finish(batch, current, signal) {
    const tip = await tipOf(batch, signal)
    for (const item of Object.values(batch.integrated)) {
      if (!tip || !await includes(batch, signal)(item.commit, tip)) throw new Error('The integration branch lost a recorded merge.')
    }
    if (batch.review?.commit === tip && reviewRejected(batch.review)) {
      blockForReview(batch)
      return
    }
    const evidence = pathOf(batch.id, `review-${randomUUID()}`)
    await mkdir(evidence, { mode: 0o700 })
    batch.stage = 'review'
    batch.review = { commit: tip, sessions: {}, reviews: {}, evidence }
    await save(batch)
    let writing = Promise.resolve()
    const persist = () => {
      const pending = writing.then(() => save(batch))
      writing = pending.catch(() => {})
      return pending
    }
    await inspectIntegration(batch.project, batch.base, { tip, signal }, async ({ path, commit, diff }) => {
      const check = await runNodeTests(ctx, path, batch.project.testFiles, signal)
      await atomicWrite(join(evidence, 'integrated-tests.txt'), testText(check))
      if (!check.passed) throw new Error('Final integration tests failed.')
      const patch = await diff()
      await atomicWrite(join(evidence, 'integrated.diff'), patch)
      await reviewPair(runSession, { title: batch.id, cwd: path, route: batch.route, signal,
        base: batch.base, commit, diff: patch, scope: `Approved Spec\n${batch.spec}\n\nApproved Tickets\n${batch.tickets.map(member => member.ticket).join('\n\n')}`,
        record: async (role, id) => { batch.review.sessions[role] = id; await persist() },
        store: async (role, text) => {
          await atomicWrite(join(evidence, `${role}.md`), `${text}\n`)
          batch.review.reviews[role] = reviewResult(text)
          await persist()
        },
      })
    })
    if (!['standards', 'spec'].every(role => batch.review.reviews[role]?.verdict === 'pass')) {
      blockForReview(batch)
      return
    }
    signal.throwIfAborted()
    if (await tipOf(batch, signal) !== tip) throw new Error('The integration branch changed during final review.')
    batch.status = batch.stage = 'delivered'
    await save(batch)
    for (const ticket of current.values()) {
      for (const attempt of ticket.attempts) {
        try {
          if (attempt.status === 'ready' && await includes(batch)(attempt.candidate, tip)) {
            await removeTicketCheckout(ticket.project, attempt.base ?? ticket.base, `${ticket.id}-${attempt.runId}`, attempt.candidate)
          }
        } catch (error) {
          rt.warn('engineering: could not clean delivered Ticket %s: %s', ticket.id, error)
        }
      }
    }
  }

  async function run(batch, signal, exchangeId) {
    const workers = new Map()
    try {
      checkWrite()
      const tip = await tipOf(batch, signal)
      if (!tip) {
        if (batch.pending || Object.keys(batch.integrated).length) throw new Error('The integration branch is missing.')
        await createIntegration(batch.base.repo, batch.branch, batch.base.commit, signal)
      }
      if (await reconcileIntegration(batch, tip, includes(batch, signal))) await save(batch)
      for (;;) {
        signal.throwIfAborted()
        const current = await records(batch, true)
        const retry = batch.retry
        const attempts = id => current.get(id)?.attempts.at(-1)
        if (retry && attempts(retry.id)?.number > retry.attempt) {
          delete batch.retry
          await save(batch)
        }
        const ready = member => member.blockedBy.every(id => batch.integrated[id])
        for (const member of batch.tickets) {
          const { id } = member
          const attempt = attempts(id)
          if (batch.integrated[id] || batch.failures[id] || batch.retry?.id === id || !ready(member)
              || workers.has(id) || attempt?.status !== 'ready') continue
          try {
            await integrate(batch, member, attempt, signal)
          } catch (error) {
            signal.throwIfAborted()
            if (batch.pending) throw error
            batch.failures[id] = { attempt: attempt.number, error: errorText(error) }
            await save(batch)
          }
        }
        for (const member of batch.tickets) {
          if (workers.size >= 2) break
          const { id } = member
          if (workers.has(id) || batch.integrated[id] || !ready(member) || (attempts(id) && batch.retry?.id !== id)) continue
          const next = await tipOf(batch, signal)
          if (!next || !await includes(batch, signal)(batch.base.commit, next)) throw new Error('The integration branch lost its approved base.')
          const base = await projectBase(batch.project, signal, next)
          const { finished } = await beginMember(batch, member, base, signal, batch.retry?.id === id ? batch.retry.reason : undefined)
          workers.set(id, finished.then(() => id))
        }
        if (workers.size) {
          workers.delete(await Promise.race(workers.values()))
          continue
        }
        if (batch.tickets.every(member => batch.integrated[member.id])) await finish(batch, current, signal)
        else {
          batch.status = 'blocked'
          batch.error = 'Some Tickets still need rework or depend on an unintegrated Ticket.'
        }
        break
      }
    } catch (error) {
      batch.status = signal.aborted ? 'interrupted' : 'blocked'
      batch.error = errorText(error)
      await Promise.allSettled(workers.values())
    }
    await save(batch)
    if (!closing) {
      await rt.deliver({ toId: batch.owner, fromName: 'Engineering Harness', role: 'reply', recordExchange: false, exchangeId,
        text: `Engineering Spec settled. Report its verified state to the user.\n${await report(batch)}` })
    }
  }

  async function launch(batch) {
    const controller = new AbortController()
    batch.status = 'running'
    batch.stage = 'integration'
    delete batch.error
    await save(batch)
    const finished = Promise.resolve().then(() => run(batch, controller.signal, randomUUID()))
      .catch(error => rt.warn('engineering: could not settle Spec %s: %s', batch.id, error))
      .finally(() => active.delete(batch.id))
    active.set(batch.id, { controller, finished })
    return report(batch)
  }

  async function start(args, current, owner, exec) {
    const spec = requiredText(args.spec, 'Spec')
    const tickets = approvedTickets(args.tickets, current?.project ?? project)
    if (current) {
      if (current.spec !== spec || JSON.stringify(current.tickets) !== JSON.stringify(tickets)) throw new Error('This Spec id was used for a different approved batch.')
      return report(current)
    }
    const claims = new Set((await manifests()).flatMap(batch => batch.tickets.map(member => member.id)))
    for (const { id } of tickets) {
      if (claims.has(id) || await find(id)) throw new Error(`Ticket id ${id} is already in use.`)
    }
    const route = routeOf(exec)
    const base = await projectBase(project, exec.signal)
    const batch = { id: args.id, owner, project, base, route, spec, tickets, integrated: byTicket(), failures: byTicket(),
      branch: `engineering/spec-${args.id}-${randomUUID()}` }
    await mkdir(join(directory, batch.id), { recursive: true, mode: 0o700 })
    await atomicWrite(pathOf(batch.id, 'spec.md'), `${spec}\n`)
    return launch(batch)
  }

  async function handle(args, exec, owner) {
    const wasActive = active.has(args.id)
    const batch = await load(args.id)
    if (batch && (batch.owner !== owner || batch.project.repo !== project.repo)) throw new Error('This Spec belongs to another Main Bot or project.')
    const needsRework = batch && !wasActive && await recover(batch)
    if (args.action === 'status') return batch ? report(batch) : 'No engineering Spec with that id.'
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (args.action === 'start') return start(args, batch, owner, exec)
    if (!batch) throw new Error('No engineering Spec with that id.')
    if (wasActive || active.has(batch.id)) throw new Error('This Spec is still running.')
    if (batch.status === 'delivered') throw new Error('This Spec already has a delivered integration commit.')
    if (args.action === 'resume' && needsRework) return report(batch)
    if (args.action === 'rework') {
      if (!batch.tickets.some(member => member.id === args.ticketId)) throw new Error('Select a Ticket from this Spec.')
      const current = await records(batch, true)
      if (batch.retry && batch.retry.id !== args.ticketId && (current.get(batch.retry.id)?.attempts.at(-1).number ?? 0) <= batch.retry.attempt) {
        throw new Error('Resume the recorded Ticket rework before starting another one.')
      }
      const ticket = current.get(args.ticketId)
      const last = ticket?.attempts.at(-1)
      if (!last || !Number.isSafeInteger(args.attempt) || args.attempt !== last.number) {
        throw new Error(`Rework requires the current attempt${last ? ` (${last.number})` : ''} of this Ticket.`)
      }
      const findings = Object.values(batch.review?.reviews ?? {}).flatMap(review => review.findings)
      if (!batch.failures[args.ticketId] && !['failed', 'rework', 'interrupted'].includes(last.status) && !findings.length) {
        throw new Error('Use resume for a verified candidate or select a Ticket that needs rework.')
      }
      batch.retry = { id: args.ticketId, attempt: last.number, reason: batch.failures[args.ticketId]?.error ?? (findings.join('\n') || last.error) }
      delete batch.integrated[args.ticketId]
      delete batch.failures[args.ticketId]
      delete batch.review
    }
    batch.route = routeOf(exec)
    return launch(batch)
  }

  ctx.tools.register(defineTool({
    name: 'engineering_spec', description: 'Run an approved dependency graph as a local engineering batch, inspect it, rework a Ticket, or resume interrupted integration.',
    parameters: {
      action: { type: 'string', enum: ['start', 'status', 'rework', 'resume'], required: true },
      id: { type: 'string', required: true, description: 'Stable lowercase Spec slug' },
      spec: textParam('Approved Spec for start'), tickets: { type: 'array', items: memberSchema },
      ticketId: textParam('Batch Ticket id for rework'), attempt: { type: 'integer', description: 'Current Ticket attempt for rework' },
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Specs in its own chat.')
      if (!ticketId.test(args.id)) throw new Error('Use a lowercase Spec slug of at most 40 characters.')
      const request = () => handle(args, exec, owner)
      return inOrder(commands, args.id, args.action === 'start' ? () => admit(request) : request)
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  async function stop() {
    closing = true
    await Promise.allSettled(commands.values())
    const running = [...active.values()]
    for (const entry of running) entry.controller.abort()
    await Promise.allSettled(running.map(entry => entry.finished))
  }
  return { reserved, overview, stop }
}
