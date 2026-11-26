import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createProjectRegistry } from './engineering-projects.js'
import { mergeDelivered, openCheckout, projectBase, removeTicketCheckout } from './engineering-worktree.js'
import { reviewPair, reviewResult, sessionRunner, verificationRecord } from './engineering-sessions.js'
import { installSpec } from './engineering-spec.js'
import { atomicWrite, inOrder, readState, recordedDiff, requiredText, storedIds, textParam, ticketId } from './engineering-state.js'
import { output } from './tools.js'

const MAIN_GUIDANCE = [
  'Lead the engineering project through verified delivery in this chat. Work backward from the user’s goal and acceptance criteria to the next decision or result.',
  'For a project status or next-step question, call engineering_ticket overview. If no active repository is registered yet, register or select one with engineering_project (or align Main’s working folder). Read the relevant project decisions, local tracker files and current Ticket status before answering. Look up the original confirmation with read_own_chat when the approved scope is unclear.',
  'Choose the Matt workflow that fits the work. Clarify decisions with grill-with-docs. For a bounded change, use one small Ticket. For an unclear larger effort, use wayfinder to expose decisions and prototype when a decision needs observable behavior. Use triage for incoming raw issues and diagnosing-bugs to establish a reproducible failure. Use architecture review for observed structural friction.',
  'For work that spans sessions, turn confirmed decisions into a Spec and split it into testable Tickets. Explain the remaining path, dependencies, decisions the user needs to make and what will count as done. Follow the invocation rules of the relevant Skill.',
  'When a milestone settles, proactively tell the user what is evidenced, the next useful action and why it matters. After a scope correction, check which decisions, Specs or Tickets it affects and use the revised acceptance criteria.',
  'Before engineering_ticket start, present the short Spec and Ticket with explicit acceptance criteria and wait for the user to confirm them. You can keep talking while a run is active. Report delivery when engineering_ticket status or a verified completion receipt confirms it.',
  'For an approved Spec with multiple dependent Tickets, use engineering_spec to start the batch and read its integrated status. A verified individual candidate can still be waiting for integration. Report a batch delivered when its integrated SHA has passing dual-axis review verdicts.',
  'For rework, explain the concrete findings and use the current attempt number when the user authorizes it. After delivery, keep delivered branches isolated until the user confirms merging; ground any Retro improvement in the run evidence.',
].join('\n')

// The launcher passes its explicit initial project as JSON; an empty value keeps the
// static engineering config. A malformed explicit value is a startup error.
export function initialEngineeringProject(config, raw = process.env.DS_BOT_INITIAL_ENGINEERING_PROJECT) {
  const value = typeof raw === 'string' ? raw.trim() : raw
  if (value === undefined || value === null || value === '') return config
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('DS_BOT_INITIAL_ENGINEERING_PROJECT must be JSON.')
  }
  if (parsed === null) return config
  if (typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.repo !== 'string' || !parsed.repo) {
    throw new Error('DS_BOT_INITIAL_ENGINEERING_PROJECT must be a JSON object with a repo path.')
  }
  // The launch seed supplies the initial project; other engineering settings still
  // come from the profile config.
  return { ...config, ...parsed }
}

function recordedSessions(root, warn) {
  const sessions = new Set()
  let directories
  try { directories = readdirSync(root, { withFileTypes: true }) } catch (error) {
    if (error.code !== 'ENOENT') warn('engineering: could not read the ticket directory: %s', error)
    return sessions
  }
  for (const entry of directories) {
    if (!entry.isDirectory() || !ticketId.test(entry.name)) continue
    try {
      const ticket = JSON.parse(readFileSync(join(root, entry.name, 'state.json'), 'utf8'))
      for (const attempt of ticket.attempts) {
        for (const id of Object.values(attempt.sessions ?? {})) if (typeof id === 'string') sessions.add(id)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') warn('engineering: could not read the Sessions for %s: %s', entry.name, error)
    }
  }
  return sessions
}

export function install(rt) {
  const configured = initialEngineeringProject(rt.config.engineering)
  const { ctx } = rt
  const root = join(rt.home, 'engineering')
  // Older Tickets used ordinary DSH Session ids. Keep their Sessions closed too.
  const runSession = sessionRunner(rt, recordedSessions(root, rt.warn))
  const active = new Map()
  const commands = new Map()
  const admissions = new Map()
  const admit = run => inOrder(admissions, 'tickets', run)
  let closing = false

  const ownerOf = agent => {
    const owner = rt.chatOwners.get(agent?.id)
    return rt.isMain(owner) ? owner : undefined
  }

  function checkWrite() {
    const reason = rt.readOnly()
    if (reason !== undefined) throw new Error(reason)
    if (!rt.ownsHomeLock()) throw new Error('This Host must hold the Bot home lock to change engineering Tickets.')
  }

  const projects = createProjectRegistry({ root, configured, rt, checkWrite })
  const resolveProject = async (owner, signal) => (await projects.listState(owner, signal)).active
  const find = id => readState(join(root, id))

  function routeOf(exec) {
    const { provider, model, reasoningEffort } = exec.agent.session.requestHeader()?.config ?? {}
    if (!provider || !model || rt.isLocalAgentRoute?.(provider)) throw new Error('Select a DSH model route for Main before running engineering work.')
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  }

  async function overview(owner, signal) {
    const projectState = await projects.listState(owner, signal)
    const activeProject = projectState.active
    if (!activeProject) {
      return JSON.stringify({ repo: null, tracker: null, needsProject: true, projects: projectState.projects, tickets: [] })
    }
    const repo = activeProject.repo
    if (typeof repo !== 'string' || !isAbsolute(repo)) throw new Error('Engineering requires an absolute project path.')
    const batches = await specs.overview(owner)
    const tickets = []
    let unreadable = 0
    for (const id of await storedIds(root)) {
      try {
        const summary = await inOrder(commands, id, async () => {
          const wasActive = active.has(id)
          const ticket = await find(id)
          if (ticket?.owner !== owner || ticket.project?.repo !== repo) return
          if (ticket.batch === undefined && !wasActive) await reconcileTicket(ticket)
          const attempt = ticket.attempts.at(-1)
          return { id, attempt: attempt.number, status: attempt.status, stage: attempt.stage, candidate: attempt.candidate,
            branch: attempt.branch, batch: ticket.batch,
            ...(attempt.endReason ? { endReason: attempt.endReason } : {}),
            ...(attempt.progress ? { progress: attempt.progress } : {}),
            ...(ticket.merge?.mergeCommit ? { merged: true, merge: ticket.merge } : {}) }
        })
        if (summary) tickets.push(summary)
      } catch {
        unreadable += 1
      }
    }
    tickets.sort((left, right) => Number(left.status === 'delivered') - Number(right.status === 'delivered') || left.id.localeCompare(right.id))
    return JSON.stringify({ repo, tracker: join(repo, '.scratch'), projects: projectState.projects,
      tickets: tickets.slice(0, 24), ...(batches.length ? { batches } : {}),
      ...(tickets.length > 24 ? { remaining: tickets.length - 24 } : {}), ...(unreadable ? { unreadable } : {}) })
  }

  async function diff({ owner, kind, id }, signal) {
    if (kind !== 'ticket' && kind !== 'batch') throw new Error('Choose a Ticket or batch diff.')
    if (typeof id !== 'string' || !ticketId.test(id)) throw new Error('Use a lowercase slug of at most 40 characters.')
    const project = (await projects.listState(owner, signal)).active
    if (!project) throw new Error('Select an engineering project to read a delivery diff.')
    if (kind === 'batch') return specs.diff(owner, id, project)
    const ticket = await find(id)
    if (!ticket || ticket.owner !== owner) throw new Error('No engineering Ticket with that id.')
    if (ticket.project?.repo !== project.repo) throw new Error('This delivery belongs to another engineering project.')
    if (ticket.batch !== undefined) throw new Error('Use the batch diff for a Ticket in a batch.')
    const attempt = ticket.attempts.at(-1)
    if (attempt?.status !== 'delivered' || typeof attempt.candidate !== 'string') {
      throw new Error('A delivery diff is available after the Ticket is delivered.')
    }
    return {
      kind: 'ticket', id, sha: attempt.candidate,
      diff: await recordedDiff(join(root, ticket.id, `attempt-${attempt.number}`, 'candidate.diff')),
    }
  }

  async function save(ticket) {
    checkWrite()
    await atomicWrite(join(root, ticket.id, 'state.json'), `${JSON.stringify(ticket, null, 2)}\n`)
  }

  function report(ticket) {
    const attempt = ticket.attempts.at(-1)
    return JSON.stringify({ id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage,
      endReason: attempt.endReason, progress: attempt.progress,
      repo: ticket.project?.repo, base: (attempt.base ?? ticket.base).commit, worktree: attempt.worktree, branch: attempt.branch,
      candidate: attempt.candidate, batch: ticket.batch, checks: attempt.checks, reviews: attempt.reviews,
      verification: attempt.status === 'running' ? undefined : attempt.verification,
      attemptEvidence: join(root, ticket.id, `attempt-${attempt.number}`),
      merge: ticket.merge, error: attempt.error, evidence: join(root, ticket.id), retro: ticket.retro === true })
  }

  // Roles are derived from the project's Tickets and Spec batches, never stored as
  // team Bots: the same project start shows the same four roles and no extra Bot.
  function roleWork(tickets, batches) {
    const work = { implementer: [], standards: [], spec: [] }
    const item = (kind, record, role) => ({
      kind, id: record.id, ...(record.attempt === undefined ? {} : { attempt: record.attempt }), stage: record.stage,
      ...(record.sessions?.[role] ? { session: record.sessions[role] } : {}),
    })
    // Each reviewer records its verdict as soon as that Session settles, so a review
    // stage can have one axis finished while the other still reads the candidate.
    const reviewWork = (kind, record) => {
      for (const role of ['standards', 'spec']) {
        if (record.reviews?.[role] === undefined) work[role].push(item(kind, record, role))
      }
    }
    for (const ticket of tickets) {
      if (ticket.status !== 'running') continue
      if (ticket.stage === 'implementation') work.implementer.push(item('ticket', ticket, 'implementer'))
      if (ticket.stage === 'review') reviewWork('ticket', ticket)
    }
    for (const batch of batches) {
      if (batch.status === 'running' && batch.stage === 'review') reviewWork('batch', batch)
    }
    return work
  }

  async function roleTickets(owner, repo) {
    const tickets = []
    for (const id of await storedIds(root)) {
      try {
        const ticket = await find(id)
        if (ticket?.owner !== owner || ticket.project?.repo !== repo) continue
        const attempt = ticket.attempts.at(-1)
        if (!attempt) continue
        tickets.push({ id, attempt: attempt.number, status: attempt.status, stage: attempt.stage,
          sessions: attempt.sessions ?? {}, reviews: attempt.reviews ?? {} })
      } catch (error) {
        rt.warn('engineering: could not read %s for the role state: %s', id, error)
      }
    }
    return tickets
  }

  function rolesFor(owner, project, tickets, batches) {
    const bot = rt.botOf(owner)
    const work = roleWork(tickets, batches)
    return {
      repo: project.repo,
      name: project.name,
      main: { id: owner, name: bot?.name ?? owner, role: bot?.role ?? null, sessionId: rt.chatOf(owner) },
      items: [
        { id: 'main', state: 'ready' },
        ...['implementer', 'standards', 'spec'].map(id => ({ id, state: work[id].length > 0 ? 'working' : 'ready', work: work[id] })),
      ],
    }
  }

  function launch(ticket, attempt, parentSignal) {
    const controller = new AbortController()
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
    const finished = Promise.resolve().then(() => execute(ticket, attempt, signal)).catch(error => {
      rt.warn('engineering: could not settle %s: %s', ticket.id, error)
    }).finally(() => {
      if (active.get(ticket.id)?.runId === attempt.runId) active.delete(ticket.id)
    })
    active.set(ticket.id, { runId: attempt.runId, controller, finished })
    return finished
  }

  async function execute(ticket, attempt, signal) {
    const directory = join(root, ticket.id, `attempt-${attempt.number}`)
    let writing = Promise.resolve()
    const persist = () => {
      const pending = writing.then(() => save(ticket))
      writing = pending.catch(() => {})
      return pending
    }
    const recordSession = role => async sessionId => {
      attempt.sessions[role] = sessionId
      await persist()
    }
    const evidence = (name, content) => atomicWrite(join(directory, name), content)
    const base = attempt.base ?? ticket.base
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const checkout = await openCheckout(ticket.project, base, `${ticket.id}-${attempt.runId}`, signal)
      attempt.worktree = checkout.path
      attempt.branch = checkout.branch
      attempt.stage = 'implementation'
      attempt.progress = { startedAt: Date.now(), updatedAt: Date.now() }
      await persist()

      const prior = ticket.attempts.at(-2)
      const priorFindings = prior === undefined ? '' : `\nPrevious attempt to address\n${JSON.stringify({ reviews: prior.reviews, error: prior.error, integration: attempt.retryReason })}`
      const standardsText = base.standards ? `Pinned repository standards\n${base.standards}` : 'No repository standards file was present in the pinned commit.'
      const implResult = await runSession({
        title: `${ticket.id} Implementer`, cwd: checkout.path, route: attempt.route, role: 'implement',
        record: recordSession('implementer'), signal,
        budgetMs: rt.config.engineering?.implementerBudgetMs,
        heartbeatMs: rt.config.engineering?.implementerHeartbeatMs,
        onProgress: async progress => {
          attempt.progress = { ...attempt.progress, ...progress }
          await persist()
        },
        prompt: [
          'Engineering Implementer. Work only on this Ticket inside your isolated Git worktree.',
          'Follow the relevant Matt Skills (such as tdd and implement) via the skill tool. Use the standard file, search, and sandboxed bash tools to read, edit, or create any project files (code, tests, configs, documentation) and run project checks.',
          'Leave clean changes in the worktree (or commit on this branch). The Host will verify worktree safety, create the candidate commit if needed, and pass your verification command log and Git diff to independent Standards and Spec reviewers.',
          standardsText,
          `Approved Spec\n${ticket.spec}`, `Approved Ticket\n${ticket.body}`, priorFindings,
        ].join('\n\n'),
      })
      const implText = typeof implResult === 'string' ? implResult : implResult?.text ?? ''
      const verification = typeof implResult === 'string' ? '' : implResult?.verification ?? ''
      const commands = typeof implResult === 'string' ? [] : implResult?.commands ?? []
      const skills = typeof implResult === 'string' ? [] : implResult?.skills ?? []
      await evidence('implementer.md', `${implText}\n`)
      await evidence('verification.md', `${verification}\n`)
      await evidence('verification.json', `${JSON.stringify(verificationRecord(commands, skills), null, 2)}\n`)
      attempt.checks = { commands: commands.length, failedCommands: commands.filter(c => c.status === 'failed' || c.status === 'error').length, skills }
      attempt.verification = verification
      attempt.endReason = 'completed'
      attempt.progress = { ...attempt.progress, phase: 'completed', elapsedMs: implResult.durationMs,
        budgetMs: implResult.budgetMs, updatedAt: Date.now() }
      attempt.finishedAt = Date.now()
      const unfinished = commands.filter(entry => entry.status === 'unknown' || entry.status === 'aborted')
      if (unfinished.length > 0) {
        throw new Error(`The Implementer ended with ${unfinished.length} verification command(s) still running or stopped; the Ticket cannot be delivered from partial evidence.`)
      }

      const candidate = await checkout.commit()
      attempt.candidate = candidate.commit
      attempt.stage = 'verification'
      await evidence('candidate.diff', candidate.diff)
      await persist()
      await checkout.verifyCandidate(candidate.commit)

      if (ticket.batch === undefined || ticket.review === true) {
        attempt.stage = 'review'
        await persist()
        await reviewPair(runSession, { title: ticket.id, cwd: checkout.path, route: attempt.route, signal,
          base, commit: candidate.commit, diff: candidate.diff, verification,
          scope: `Approved Spec\n${ticket.spec}\n\nApproved Ticket\n${ticket.body}`,
          record: (role, id) => recordSession(role)(id),
          store: async (role, text) => {
            await evidence(`${role}.md`, `${text}\n`)
            attempt.reviews[role] = reviewResult(text)
            await persist()
          },
        })
        await checkout.verifyCandidate(candidate.commit)
      }
      signal.throwIfAborted()
      const passed = Object.values(attempt.reviews).every(review => review.verdict === 'pass')
      attempt.status = !passed ? 'rework' : ticket.batch === undefined ? 'delivered' : 'ready'
      attempt.stage = attempt.status
    } catch (error) {
      const endReason = error.endReason ?? (signal.aborted ? 'cancelled' : 'failed')
      const failureEvidence = error.evidence
      // A later review failure must not replace the Implementer evidence already on
      // the attempt; only an Implementer failure adds the partial trace.
      if (failureEvidence && attempt.verification === undefined) {
        await evidence('implementer.md', `The Implementer did not return a final answer.\nEnd reason: ${endReason}\n`)
        await evidence('verification.md', `${failureEvidence.verification}\n`)
        await evidence('verification.json', `${JSON.stringify(verificationRecord(failureEvidence.commands, failureEvidence.skills), null, 2)}\n`)
        attempt.checks = { commands: failureEvidence.commands.length,
          failedCommands: failureEvidence.commands.filter(entry => entry.status === 'failed' || entry.status === 'error').length,
          skills: failureEvidence.skills }
        attempt.verification = failureEvidence.verification
        attempt.progress = { ...attempt.progress, phase: endReason, elapsedMs: failureEvidence.durationMs,
          budgetMs: failureEvidence.budgetMs, updatedAt: Date.now() }
      } else {
        attempt.progress = { ...attempt.progress, phase: endReason, updatedAt: Date.now() }
      }
      attempt.endReason = endReason
      attempt.status = endReason === 'cancelled' ? 'interrupted' : 'failed'
      const message = String(error.message ?? error).slice(0, 1500)
      attempt.error = endReason === 'cancelled'
        ? 'The attempt was cancelled before it completed. Its worktree and any recorded verification were preserved.'
        : endReason === 'timeout'
          ? `${message} Its worktree and any recorded verification were preserved for a new attempt.`
          : message
      attempt.finishedAt = Date.now()
    }
    await persist()
    if (active.get(ticket.id)?.runId === attempt.runId) active.delete(ticket.id)
    if (!closing && ticket.batch === undefined) {
      await rt.deliver({ toId: ticket.owner, fromName: 'Engineering Harness', role: 'reply', recordExchange: false, exchangeId: attempt.runId,
        text: `Engineering Ticket settled. Report the verified state to the user.\n${report(ticket)}` })
    }
  }

  async function archiveSessions(sessions) {
    await Promise.all(Object.values(sessions ?? {}).map(async id => {
      try { await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true }) } catch (error) {
        rt.warn('engineering: could not archive interrupted Session %s: %s', id, error)
      }
    }))
  }

  async function reconcileTicket(current) {
    const previous = current?.attempts.at(-1)
    if (previous?.status === 'running' && active.get(current.id)?.runId !== previous.runId
      && !closing && rt.readOnly() === undefined && rt.ownsHomeLock()) {
      previous.status = 'interrupted'
      previous.error = 'The previous Host stopped before recording the outcome of this attempt.'
      await save(current)
      await archiveSessions(previous.sessions)
    }
    return current
  }

  async function initializeTicket(ticket) {
    const directory = join(root, ticket.id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await atomicWrite(join(directory, 'spec.md'), `${ticket.spec}\n`)
    await atomicWrite(join(directory, 'ticket.md'), `${ticket.body}\n`)
    return { ...ticket, attempts: [] }
  }

  async function begin(ticket, route, signal, options = {}) {
    signal.throwIfAborted()
    const attempt = { number: ticket.attempts.length + 1, runId: randomUUID(), status: 'running', stage: 'implementation',
      route, checks: {}, sessions: {}, reviews: {}, ...options }
    ticket.attempts.push(attempt)
    await save(ticket)
    return { finished: launch(ticket, attempt, ticket.batch === undefined ? undefined : signal) }
  }

  function readMember(batch, id, reconcile) {
    const read = async () => {
      const wasActive = active.has(id)
      const ticket = await find(id)
      if (ticket && (ticket.batch !== batch.id || ticket.owner !== batch.owner)) throw new Error('A batch Ticket id is already in use.')
      if (reconcile && !wasActive) await reconcileTicket(ticket)
      return ticket
    }
    return reconcile ? inOrder(commands, id, read) : read()
  }

  function beginMember(batch, member, base, signal, retryReason) {
    return inOrder(commands, member.id, async () => {
      let ticket = await readMember(batch, member.id)
      if (active.has(member.id)) throw new Error('The batch Ticket is already running.')
      if (!ticket) {
        ticket = await initializeTicket({ id: member.id, batch: batch.id, owner: batch.owner,
          project: { ...batch.project }, base, spec: batch.spec, body: member.ticket, review: member.review })
      }
      return begin(ticket, batch.route, signal, { base, retryReason })
    })
  }

  async function mergeTicketCore({ owner, id, confirm, targetBranch }, signal) {
    const wasActive = active.has(id)
    const current = await find(id)
    if (!current) throw new Error('No engineering Ticket with that id.')
    if (current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
    if (!wasActive) await reconcileTicket(current)
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (current.batch) throw new Error('Use engineering_spec to merge this batch Ticket.')
    if (confirm !== true) throw new Error('Merging a delivered Ticket requires explicit confirmation (confirm: true).')
    const last = current.attempts.at(-1)
    if (last?.status !== 'delivered' || !last.candidate) throw new Error('Merge requires a delivered Ticket.')
    if (current.merge?.mergeCommit) return current
    // The delivered attempt may have started from a newer base than the Ticket's
    // original base; merge, clean up, and report from that same attempt base.
    const base = last.base ?? current.base
    const result = await mergeDelivered(current.project.repo, { branch: last.branch, commit: last.candidate, base, targetBranch }, signal)
    await removeTicketCheckout(current.project, base, `${current.id}-${last.runId}`, last.candidate)
      .catch(error => rt.warn('engineering: could not clean merged Ticket %s: %s', current.id, error))
    current.merge = { ...result, ...(base?.commit ? { base: base.commit } : {}), mergedAt: Date.now() }
    await save(current)
    return current
  }

  async function handle(args, exec, owner) {
    if (args.action === 'merge') return report(await mergeTicketCore({ owner, id: args.id, confirm: args.confirm, targetBranch: args.targetBranch }, exec.signal))
    const wasActive = active.has(args.id)
    const current = await find(args.id)
    if (current && current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
    if (!wasActive) await reconcileTicket(current)
    const previous = current?.attempts.at(-1)
    if (args.action === 'status') return current ? report(current) : 'No engineering Ticket with that id.'
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (current?.batch || (args.action === 'start' && await specs.reserved(args.id))) throw new Error('Use engineering_spec to change this batch Ticket.')
    if (args.action === 'retro') {
      if (current?.attempts.at(-1).status !== 'delivered') throw new Error('Retro requires a delivered Ticket.')
      await atomicWrite(join(root, args.id, 'retro.md'), `${requiredText(args.text, 'Retro')}\n`)
      current.retro = true
      await save(current)
      return report(current)
    }
    if (args.action === 'start' && current) {
      if (current.spec !== requiredText(args.spec, 'Spec') || current.body !== requiredText(args.ticket, 'Ticket')) {
        throw new Error('This Ticket id was already used for a different Spec or Ticket.')
      }
      return report(current)
    }
    if (args.action === 'rework') {
      if (!previous) throw new Error('No engineering Ticket with that id.')
      if (!Number.isSafeInteger(args.attempt) || args.attempt < 1) throw new Error('Rework requires the current attempt number from status.')
      if (args.attempt !== previous.number) throw new Error(`Attempt ${previous.number} is current. Rework was not started.`)
      if (previous.status === 'running') throw new Error(`Attempt ${previous.number} is still running. Rework was not started.`)
      if (previous.status === 'delivered') throw new Error('The Ticket already has a delivered candidate.')
    }
    const route = routeOf(exec)
    let ticket = current
    if (!ticket) {
      const project = await resolveProject(owner, exec.signal)
      if (!project) throw new Error('No active engineering project. Register or select a Git repository with engineering_project first.')
      const spec = requiredText(args.spec, 'Spec')
      const body = requiredText(args.ticket, 'Ticket')
      const base = await projectBase(project, exec.signal)
      ticket = await initializeTicket({ id: args.id, owner, project, base, spec, body })
    }
    await begin(ticket, route, exec.signal)
    return report(ticket)
  }

  ctx.tools.register(defineTool({
    name: 'engineering_project',
    description: 'List, register, select, or remove local Git engineering projects for this Main Bot without restarting.',
    parameters: {
      action: { type: 'string', enum: ['list', 'register', 'select', 'remove'], required: true },
      repo: { type: 'string', description: 'Absolute path to the Git repository root' },
      worktrees: { type: 'string', description: 'Optional absolute worktrees root outside repo' },
      name: { type: 'string', description: 'Optional short project label' },
      select: { type: 'boolean', description: 'Activate after registering (default true)' },
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering projects in its own chat.')
      if (args.action === 'list') return JSON.stringify(await projects.listState(owner, exec.signal))
      if (args.action === 'register') return JSON.stringify(await projects.register({ owner, repo: args.repo, worktrees: args.worktrees, name: args.name, select: args.select }, exec.signal, exec))
      if (args.action === 'select') return JSON.stringify(await projects.select({ owner, repo: args.repo }, exec))
      return JSON.stringify(await projects.remove({ owner, repo: args.repo }))
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  ctx.tools.register(defineTool({
    name: 'engineering_ticket', description: 'Read the active project overview, start an approved Ticket, check one Ticket, rework a specific attempt, merge a delivered Ticket, or save a delivery retrospective.',
    parameters: {
      action: { type: 'string', enum: ['overview', 'start', 'status', 'rework', 'retro', 'merge'], required: true },
      id: { type: 'string', description: 'Stable lowercase Ticket slug, required for actions other than overview' },
      spec: textParam('Approved Spec Markdown for start'), ticket: textParam('Approved Ticket Markdown for start'),
      attempt: { type: 'integer', description: 'Current attempt number for rework' },
      text: textParam('Evidence-based retrospective Markdown for retro'),
      confirm: { type: 'boolean', description: 'Explicit user confirmation for merge' },
      targetBranch: { type: 'string', description: 'Optional target branch name for merge' },
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Tickets in its own chat.')
      if (args.action === 'overview') return overview(owner, exec.signal)
      if (typeof args.id !== 'string' || !ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
      const request = () => inOrder(commands, args.id, () => handle(args, exec, owner))
      return args.action === 'start' ? admit(request) : request()
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  const specs = installSpec(rt, { resolveProject, root, ownerOf, routeOf, checkWrite, admit, find, readMember, beginMember, archiveSessions, runSession })
  rt.engineering = {
    async state(owner, signal) {
      const [projectState, summaryText, batches] = await Promise.all([
        projects.listState(owner, signal),
        overview(owner, signal),
        specs.details(owner, signal),
      ])
      const summary = JSON.parse(summaryText)
      const roles = projectState.active
        ? rolesFor(owner, projectState.active, await roleTickets(owner, projectState.active.repo), batches)
        : null
      return { ...projectState, ...summary, batches, roles }
    },
    registerProject: (args, signal) => projects.register(args, signal),
    selectProject: args => projects.select(args),
    removeProject: args => projects.remove(args),
    diff: (args, signal) => diff(args, signal),
    async mergeTicket(args, signal) {
      if (typeof args?.id !== 'string' || !ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
      return JSON.parse(report(await inOrder(commands, args.id, () => mergeTicketCore(args, signal))))
    },
    async mergeBatch(args, signal) {
      return JSON.parse(await specs.merge(args, signal))
    },
  }
  ctx.effect(() => ctx.systemPrompt?.section({ name: 'engineering-ticket', order: 641, interpolate: false,
    text: ({ agent }) => ownerOf(agent) === undefined ? '' : MAIN_GUIDANCE }), 'ds-bot: engineering guidance')
  ctx.effect(() => async () => {
    closing = true
    await specs.stop()
    await Promise.allSettled(commands.values())
    const running = [...active.values()]
    for (const entry of running) entry.controller.abort()
    await Promise.allSettled(running.map(entry => entry.finished))
  }, 'ds-bot: stop engineering')
}
