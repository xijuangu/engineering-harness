import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createProjectRegistry } from './engineering-projects.js'
import { branchTip, manualCandidate, mergeDelivered, openAdoptedCheckout, openCheckout, openRetainedCheckout, projectBase, removeTicketCheckout } from './engineering-worktree.js'
import { reviewPair, reviewResult, sessionRunner, verificationRecord } from './engineering-sessions.js'
import { ensureRoster, ROSTER_ROLES, rosterBot, rosterView } from './engineering-roster.js'
import { installSpec } from './engineering-spec.js'
import { atomicWrite, checkMergeApproval, checkSelectedProject, inOrder, isRecordKey, projectRecords, promptEvidence, recordedDiff, recordKey, requiredText, sameProject, storedIds, textParam, ticketId } from './engineering-state.js'
import { output } from './tools.js'

const MAIN_GUIDANCE = [
  'Lead the engineering project through verified delivery in this chat. Work backward from the user’s goal and acceptance criteria to the next decision or result.',
  'A project has an engineering roster of real team Bots: an Implementer, two review axes (Standards and Spec), a Verifier, a Merger, and specialists (Researcher, Prototyper, Debugger, Architect). They are prepared when the project is registered or selected, and they are the same Bots in the sidebar on every start. Before the first Ticket, tell the user they can open each Bot and set its model and role instructions; their current model and any problem with it appear in engineering_ticket overview under roster.',
  'For a project status or next-step question, call engineering_ticket overview. If no active repository is registered yet, register or select one with engineering_project (or align Main’s working folder). Read the relevant project decisions, local tracker files and current Ticket status before answering. Look up the original confirmation with read_own_chat when the approved scope is unclear.',
  'Use the DSH Skill catalog to choose a method for the current engineering goal. Load applicable Skills with the skill tool as you reach their decisions, including when moving from clarification to planning. You can act on a natural-language request without waiting for a slash command. Keep the process proportionate to the work.',
  'Handle small authorized changes directly when that fits the work. When starting a Ticket, choose whether it needs independent Standards and Spec review. Use review: false when you and the user plan to rely on the recorded project checks for that Ticket, and explain the choice.',
  'For work that spans sessions, turn confirmed decisions into a Spec and split it into testable Tickets. Explain the remaining path, dependencies, decisions the user needs to make and what will count as done. When a specialist can contribute, send the matching Bot your question, project location, relevant Skill or method, and the result you need via message_bot. It will reply when the work ends.',
  'When a milestone settles, proactively tell the user what is evidenced, the next useful action and why it matters. After a scope correction, check which decisions, Specs or Tickets it affects and use the revised acceptance criteria.',
  'Before engineering_ticket start, present the short Spec and Ticket with explicit acceptance criteria and wait for the user to confirm them. Starting a Ticket hands it to the Implementer Bot as real work: end your turn after the call. Its receipt arrives later as a [Reply from …] message, which brings you back to report; never poll, sleep or look for it in a loop. You can keep talking to the user while the Bot works.',
  'Report the candidate SHA, the Bot and Session for each role that ran, actual checks and outcomes, and any review verdicts on that SHA. Say when the plan omitted independent review.',
  'Use verificationCommit in a Ticket or batch integration receipt to identify the fixed checkout used for the checks. When it is absent, describe the recorded checks in their Session and attempt. Separate shell command counts from test outcomes. Check reportedPipelineFailures and output for red tests hidden by a successful wrapper.',
  'For an approved Spec with multiple dependent Tickets, use engineering_spec when a batch is helpful. The Merger Bot hands back combined checks on the integrated SHA. Choose whether the batch needs independent final review and report the review outcomes when requested.',
  'For rework, explain the concrete findings and use the current attempt number when the user authorizes it. A new attempt runs on the Bots as they are configured now. After delivery, keep delivered branches isolated until the user confirms merging; ground any Retro improvement in the run evidence.',
  'Before merging, check the final candidate SHA, the recorded verification, the review outcomes when requested, and the target branch. Get the user’s confirmation for that candidate. For Ticket and batch merges send the exact approved SHA in expectedCommit. Never replace it with a later SHA. If the branch moved, explain which evidence belongs to the earlier SHA and get approval to adopt the current tip before merging.',
  'When the branch tip still matches the candidate SHA in the Ticket receipt, explain any evidence gaps and their effect. If the user explicitly accepts those gaps for that SHA, pass it as acceptEvidenceFor along with confirm: true. A conditional approval only applies when its stated conditions are met.',
  'When an attempt failed or the Host stopped it, keep its worktree: report what was retained and, only after the user confirms continuing that attempt, use engineering_ticket resume with the current attempt number and confirm: true. When the user finished the work by hand and identifies its commit, use engineering_ticket adopt with the full local commit SHA, its source branch or worktree, and confirm: true. The Verifier Bot then runs the project verification in an isolated worktree and the usual independent review follows on the resulting candidate.',
  'A message_bot follow-up goes to the Bot’s current chat. For a formal Ticket, use the engineering tools to continue its task Session.',
  'Use resume for an interrupted task to continue the same Bot conversation with the retained work. Use rework for a fresh start. After resuming, wait for the reply and compare the Session with the source attempt before reporting what was recovered.',
  'For a failed or interrupted batch member, use engineering_spec resume with its batch id, ticketId, current attempt and confirm: true after confirmation. Leave integrated members in place. Use rework when the user wants a fresh checkout.',
  'When an adopted candidate could not finish verification, resume its current attempt after confirmation to rerun verification and the requested review on the same SHA.',
  'When you report a Ticket or batch, its receipt lists the Skill loads recorded so far with the source Session and result. A Ticket lists new calls for this attempt. For a resumed Session, also check history by Session id for earlier loads. A failed result means the call did not return the Skill body. Use tests and reviews to assess whether the work followed the Skill.',
].join('\n')

const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const wantsReview = ticket => ticket.review ?? (ticket.batch === undefined)

// Only the two lines deliberately written for Git may leave the private receipt.
function candidateMessage(id, text) {
  const lines = typeof text === 'string' ? text.split(/\r?\n/) : []
  const field = (label, limit) => {
    const values = lines.filter(line => line.startsWith(label))
    if (values.length !== 1) return
    const value = values[0].slice(label.length).trim()
    if (value && value.length <= limit && !value.includes('\0')) return value
  }
  const subject = field('Git subject:', 100) ?? `Implement ${id.replaceAll('-', ' ')}`
  return [subject, field('Git reason:', 320), `Ticket: ${id}`].filter(Boolean).join('\n\n')
}

function commandChecks(commands) {
  const count = status => commands.filter(entry => entry.status === status).length
  const unknown = count('unknown')
  const aborted = count('aborted')
  const stopped = count('stopped')
  const reportedPipelineFailures = commands.filter(entry => entry.reportedPipelineExit > 0).length
  return {
    commands: commands.length,
    failedCommands: count('failed') + count('error'),
    ...(unknown > 0 ? { unknownCommands: unknown } : {}),
    ...(aborted > 0 ? { abortedCommands: aborted } : {}),
    ...(stopped > 0 ? { stoppedCommands: stopped } : {}),
    ...(reportedPipelineFailures ? { reportedPipelineFailures } : {}),
  }
}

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
    if (!entry.isDirectory() || !isRecordKey(entry.name)) continue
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
  const records = projectRecords(root)
  const find = records.find

  // The live project entry a Ticket works in, when the owner still has it selected;
  // else the snapshot the Ticket stored when it started.
  async function projectOfTicket(owner, stored, signal) {
    const live = await resolveProject(owner, signal)
    return live && (stored?.repo === undefined || live.repo === stored.repo) ? live : stored
  }

  // The engineering Bots of this project and owner. A writable Host prepares every
  // missing role before work starts; a read-only one shows what was recorded without
  // touching the team.
  const preparesRoster = () => typeof rt.createBot === 'function' && typeof rt.saveSection === 'function'
    && rt.readOnly() === undefined && rt.ownsHomeLock()
  async function rosterFor(owner, project, { create = false } = {}) {
    if (project?.repo === undefined) return undefined
    if (!create || !preparesRoster()) return project.rosters?.[owner]
    const ensured = await inOrder(commands, `roster:${project.repo}:${owner}`, async () => {
      // Two first readers (the project state and the overview) can hold snapshots
      // taken before the roster was written. Read the stored entry again inside the
      // lock, so the first reader prepares one roster and the second reuses it.
      const fresh = await projects.get(project.repo)
      if (fresh === undefined) throw new Error('The engineering project is no longer registered.')
      return ensureRoster(rt, {
        owner, project: fresh, roster: fresh.rosters?.[owner],
        persist: next => projects.saveRoster({ owner, repo: project.repo, roster: next }),
      })
    })
    const next = { sectionId: ensured.sectionId, sectionName: ensured.sectionName, bots: ensured.bots, preparedAt: ensured.preparedAt }
    project.rosters = { ...project.rosters, [owner]: next }
    return next
  }

  let initialRosters
  function prepareRosters() {
    if (!preparesRoster() || (configured?.repo === undefined && !existsSync(join(root, 'projects.json')))) return undefined
    initialRosters ??= Promise.all(rt.state.mainBotIds.map(async owner => {
      const project = await resolveProject(owner)
      await rosterFor(owner, project, { create: true })
    })).catch(error => {
      initialRosters = undefined
      rt.warn('engineering: could not prepare the project roster: %s', error)
    })
    return initialRosters
  }

  async function registerProject(args, signal, exec) {
    const result = await projects.register(args, signal, exec)
    const roster = await rosterFor(args.owner, result.project, { create: true })
    return { ...result, roster: rosterSummary(args.owner, result.project, roster) }
  }

  async function selectProject(args, exec) {
    const result = await projects.select(args, exec)
    const roster = await rosterFor(args.owner, result.project, { create: true })
    return { ...result, roster: rosterSummary(args.owner, result.project, roster) }
  }
  function roleBots(owner, roster) {
    const bots = { chief: owner }
    for (const entry of ROSTER_ROLES) bots[entry.role] = roster?.bots?.[entry.role]
    return bots
  }
  // A role this work needs must be a live Bot whose model is served, or the start
  // names the role and Bot that must be fixed first.
  async function checkRoles(owner, roster, roles) {
    if (roster === undefined) return
    // A settings change clears the cached catalog before its next read. Use the
    // returned snapshot so the check never treats that gap as an unavailable model.
    const models = await rt.catalog?.()
    for (const role of roles) {
      const entry = ROSTER_ROLES.find(item => item.role === role)
      const bot = rosterBot(rt, { owner, roster, role })
      if (bot === undefined) throw new Error(`The ${entry.label} Bot is missing from this project. Select the project again to prepare the roster.`)
      if (!bot.model) throw new Error(`The ${entry.label} Bot ${bot.name} has no model. Set one in its Bot settings before starting this work.`)
      const usable = models === undefined ? rt.isUsable?.(bot.model)
        : models.some(model => model.ref === bot.model && model.needsKey !== true)
      if (usable === false) throw new Error(`The ${entry.label} Bot ${bot.name} uses ${bot.model}, which is not served right now. Set a served model in its Bot settings before starting this work.`)
    }
  }

  async function exists(path) {
    try { await access(path); return true } catch { return false }
  }

  function routeOf(exec) {
    const { provider, model, reasoningEffort } = exec.agent.session.requestHeader()?.config ?? {}
    if (!provider || !model || rt.isLocalAgentRoute?.(provider)) throw new Error('Select a DSH model route for Main before running engineering work.')
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  }

  // The roster as a tool answer: who works this project, on which model, and what is
  // wrong with the role now.
  function rosterSummary(owner, project, roster) {
    const view = rosterView(rt, { owner, project, roster })
    return {
      section: view.section,
      items: view.items.map(item => ({ role: item.role, botId: item.botId, name: item.name,
        model: item.model, ...(item.problem ? { problem: item.problem } : {}) })),
    }
  }

  async function overview(owner, signal, { panel = false, offset = 0 } = {}) {
    const projectState = await projects.listState(owner, signal)
    const activeProject = projectState.active
    if (!activeProject) {
      return { ...(panel ? { ...projectState, batches: [], roles: null } : {}),
        repo: null, tracker: null, needsProject: true, projects: projectState.projects, tickets: [] }
    }
    const repo = activeProject.repo
    if (typeof repo !== 'string' || !isAbsolute(repo)) throw new Error('Engineering requires an absolute project path.')
    const roster = await rosterFor(owner, activeProject, { create: true })
    const batches = await specs.details(owner, activeProject, panel, signal)
    const roleTickets = []
    const tickets = []
    let unreadable = 0
    for (const id of await storedIds(root)) {
      try {
        const summary = await inOrder(commands, id.split('@')[0], async () => {
          const wasActive = active.has(id)
          const ticket = await records.read(id)
          if (ticket?.owner !== owner || !await sameProject(ticket, repo)) return
          if (ticket.batch === undefined && !wasActive) await reconcileTicket(ticket)
          const attempt = ticket.attempts.at(-1)
          if (panel) roleTickets.push(roleTicket(ticket, attempt))
          return { id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage, candidate: attempt.candidate,
            branch: attempt.branch, batch: ticket.batch,
            ...(ticket.batch === undefined && attempt.candidate ? { delivery: await deliveryOf(ticket, signal) } : {}),
            ...(attempt.endReason ? { endReason: attempt.endReason } : {}),
            ...(attempt.progress ? { progress: attempt.progress } : {}),
            ...(ticket.merge?.mergeCommit ? { merged: true, merge: ticket.merge } : {}) }
        })
        if (summary) tickets.push(summary)
      } catch {
        unreadable += 1
      }
    }
    const rank = item => item.merged ? 3 : item.batch && item.status === 'delivered' ? 2 : item.status === 'delivered' ? 1 : 0
    const order = (a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)
    tickets.sort(order)
    batches.sort(order)
    const summary = { repo, tracker: join(repo, '.scratch'), projects: projectState.projects,
      roster: rosterSummary(owner, activeProject, roster), ...(unreadable ? { unreadable } : {}) }
    if (panel) {
      return { ...projectState, ...summary, tickets, batches, roles: rolesFor(owner, activeProject, roster, roleTickets, batches) }
    }
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Use a non-negative Ticket offset.')
    const end = offset + 24
    return { ...summary, tickets: tickets.slice(offset, end), ...(batches.length ? { batches } : {}),
      ...(tickets.length > end ? { remaining: tickets.length - end, nextOffset: end } : {}) }
  }

  async function diff({ owner, kind, id, repo }, signal) {
    if (kind !== 'ticket' && kind !== 'batch') throw new Error('Choose a Ticket or batch diff.')
    if (typeof id !== 'string' || !ticketId.test(id)) throw new Error('Use a lowercase slug of at most 40 characters.')
    const project = (await projects.listState(owner, signal)).active
    checkSelectedProject(project, repo)
    if (!project) throw new Error('Select an engineering project to read a delivery diff.')
    if (kind === 'batch') return specs.diff(owner, id, project)
    const ticket = await find(id, project)
    if (!ticket || ticket.owner !== owner) throw new Error('No Ticket with that id here. It may belong to another engineering project.')
    if (ticket.batch !== undefined) throw new Error('Use the batch diff for a Ticket in a batch.')
    const attempt = ticket.attempts.at(-1)
    if (attempt?.status !== 'delivered' || typeof attempt.candidate !== 'string') {
      throw new Error('A delivery diff is available after the Ticket is delivered.')
    }
    return {
      kind: 'ticket', id, sha: attempt.candidate,
      diff: await recordedDiff(join(root, recordKey(ticket), `attempt-${attempt.number}`, 'candidate.diff')),
    }
  }

  async function save(ticket) {
    checkWrite()
    await atomicWrite(join(root, recordKey(ticket), 'state.json'), `${JSON.stringify(ticket, null, 2)}\n`, checkWrite)
  }

  const REVIEW_AXES = ['standards', 'spec']

  // A non-empty summary is not evidence by itself: a placeholder without
  // commands, an unfinished command, or a run with no passing result is not
  // recorded verification. A TDD red followed by green still counts.
  function recordedVerification(attempt) {
    const checks = attempt.checks ?? {}
    const commands = Number.isSafeInteger(checks.commands) ? checks.commands : 0
    return typeof attempt.verification === 'string' && attempt.verification.trim() !== ''
      && commands > 0
      && (checks.unknownCommands ?? 0) === 0
      && (checks.abortedCommands ?? 0) === 0
      && (attempt.adopt === undefined || (checks.failedCommands ?? 0) === 0)
      && (checks.failedCommands ?? 0) + (checks.stoppedCommands ?? 0) < commands
  }

  function evidenceNames(missing) {
    const names = missing.map(name => name === 'standards' ? 'Standards review' : name === 'spec' ? 'Spec review' : 'project verification')
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
  }

  function deliveryReason({ reviewed, final, missing, reviewRequested }) {
    const listed = evidenceNames(missing)
    return final === reviewed
      ? `The final SHA ${final} is missing ${listed} needed for a normal merge. Record the evidence or explain the gaps and ask the user whether to accept this SHA.`
      : `The Ticket branch moved from the ${reviewRequested ? 'reviewed' : 'recorded'} candidate ${reviewed} to ${final}. The final SHA ${final} has no ${listed}; the recorded evidence applies only to ${reviewed}. Adopt the final SHA before merging.`
  }

  // A stored merge is the delivery record: a branch that moves later cannot
  // rewrite it. Only an unmerged Ticket follows its active branch tip.
  async function deliveryOf(ticket, signal) {
    const attempt = ticket.attempts.at(-1)
    if (!attempt) return undefined
    const reviewRequested = wantsReview(ticket)
    const missing = [
      ...(recordedVerification(attempt) ? [] : ['verification']),
      ...REVIEW_AXES.filter(axis => attempt.reviews?.[axis]?.verdict !== 'pass'),
    ]
    const axes = Object.fromEntries(REVIEW_AXES.map(axis => [axis, attempt.reviews?.[axis]?.verdict ?? 'missing']))
    const verification = missing.includes('verification') ? 'missing' : 'recorded'
    const merge = ticket.merge
    if (typeof merge?.mergeCommit === 'string') {
      const final = typeof merge.merged === 'string' ? merge.merged : attempt.candidate
      const reviewed = typeof attempt.candidate === 'string' ? attempt.candidate : final
      return {
        state: 'merged', ...(reviewRequested ? { reviewed } : {}), reviewRequested,
        final, moved: false, merged: true, mergeCommit: merge.mergeCommit,
        verification, axes, missing,
        ...(missing.length ? { reason: `The Ticket was already merged as ${merge.mergeCommit}; the recorded evidence for the merged final SHA ${final} is missing ${evidenceNames(missing)}.` } : {}),
      }
    }
    const reviewed = typeof attempt.candidate === 'string' ? attempt.candidate : undefined
    if (!['delivered', 'rework'].includes(attempt.status) || reviewed === undefined) return { state: 'pending', reviewRequested }
    const tip = await branchTip(ticket.project?.repo, attempt.branch, signal)
    const final = tip ?? reviewed
    const moved = tip !== undefined && tip !== reviewed
    const activeMissing = moved ? ['verification', ...REVIEW_AXES] : missing
    const blocking = moved || reviewRequested ? activeMissing : activeMissing.filter(name => name === 'verification')
    return {
      state: blocking.length ? 'blocked' : 'ready',
      ...(reviewRequested ? { reviewed } : {}), final, moved, reviewRequested,
      verification: activeMissing.includes('verification') ? 'missing' : 'recorded',
      axes: Object.fromEntries(REVIEW_AXES.map(axis => [axis,
        moved || attempt.reviews?.[axis]?.verdict === undefined ? 'missing' : attempt.reviews[axis].verdict])),
      missing: activeMissing,
      ...(blocking.length ? { reason: deliveryReason({ reviewed, final, missing: blocking, reviewRequested }) } : {}),
    }
  }

  async function report(ticket) {
    const attempt = ticket.attempts.at(-1)
    return JSON.stringify({ id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage,
      endReason: attempt.endReason, progress: attempt.progress,
      repo: ticket.project?.repo, base: (attempt.base ?? ticket.base).commit, worktree: attempt.worktree, branch: attempt.branch,
      checkout: attempt.checkout, continuation: attempt.continuation, adopt: attempt.adopt,
      candidate: attempt.candidate, batch: ticket.batch, checks: attempt.checks, sessions: attempt.sessions,
      bots: attempt.bots, config: attempt.config, receipt: attempt.receipt,
      skills: attempt.skills ?? [], reviews: attempt.reviews,
      verification: attempt.status === 'running' ? undefined : attempt.verification,
      verificationCommit: attempt.verificationCommit ?? null, verificationFrom: attempt.verificationFrom,
      delivery: await deliveryOf(ticket),
      attemptEvidence: join(root, recordKey(ticket), `attempt-${attempt.number}`),
      history: ticket.attempts.map(entry => ({ number: entry.number, status: entry.status, stage: entry.stage,
        base: (entry.base ?? ticket.base).commit, worktree: entry.worktree, branch: entry.branch, checkout: entry.checkout,
        candidate: entry.candidate, verificationCommit: entry.verificationCommit ?? null, verificationFrom: entry.verificationFrom,
        continuation: entry.continuation?.sourceAttempt, adopt: entry.adopt?.commit,
        bots: entry.bots, config: entry.config, receipt: entry.receipt,
        sessions: entry.sessions, skills: entry.skills ?? [], checks: entry.checks, reviews: entry.reviews,
        error: entry.error, evidence: join(root, recordKey(ticket), `attempt-${entry.number}`) })),
      merge: ticket.merge, error: attempt.error, evidence: join(root, recordKey(ticket)), retro: ticket.retro === true })
  }

  // What each role is doing, read from the Tickets and batches: the same Session ids
  // the attempt recorded and the Bot that owns each one.
  function roleWork(tickets, batches) {
    const work = { implementer: [], standards: [], spec: [], verifier: [], merger: [] }
    const item = (kind, record, role) => ({
      kind, id: record.id, ...(record.attempt === undefined ? {} : { attempt: record.attempt }), stage: record.stage,
      ...(record.bots?.[role] ? { bot: record.bots[role] } : {}),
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
      if (ticket.stage === 'verification' && ticket.adopt === true) work.verifier.push(item('ticket', ticket, 'verifier'))
      if (ticket.stage === 'review') reviewWork('ticket', ticket)
    }
    for (const batch of batches) {
      if (batch.status !== 'running') continue
      if (batch.stage === 'integration' || batch.stage === 'verification') work.merger.push(item('batch', batch, 'merger'))
      if (batch.stage === 'review') reviewWork('batch', batch)
    }
    return work
  }

  function roleTicket(ticket, attempt) {
    return { id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage, batch: ticket.batch,
      adopt: attempt.adopt !== undefined, bots: attempt.bots ?? {}, sessions: attempt.sessions ?? {}, reviews: attempt.reviews ?? {},
      sessionHistory: ticket.attempts.flatMap(entry => Object.entries(entry.sessions ?? {}).map(([role, sessionId]) => ({ attempt: entry.number, role, sessionId }))) }
  }

  // The engineering roles as the panel shows them: the real Bot behind each role, the
  // model and instructions it runs with, what it is doing now, and why it cannot.
  function rolesFor(owner, project, roster, tickets, batches) {
    const bot = rt.botOf(owner)
    const work = roleWork(tickets, batches)
    const view = rosterView(rt, { owner, project, roster })
    // An older task record may lack its id, attempt or axis. When the Session is one a
    // Ticket or batch recorded, recover that attribution so the history still reads true.
    const bySession = new Map()
    for (const ticket of tickets) {
      for (const { attempt, role, sessionId } of ticket.sessionHistory ?? []) {
        if (typeof sessionId === 'string') bySession.set(sessionId, { kind: ticket.batch === undefined ? 'ticket' : 'batch', id: ticket.id, attempt, role })
      }
    }
    for (const batch of batches) {
      for (const [role, sessionId] of Object.entries(batch.sessions ?? {})) {
        if (typeof sessionId === 'string') bySession.set(sessionId, { kind: 'batch', id: batch.id, role })
      }
    }
    const resolve = task => {
      if (task.id != null) return task
      const known = bySession.get(task.sessionId)
      return known === undefined ? task : { ...task, ...known }
    }
    return {
      repo: project.repo,
      name: project.name,
      section: view.section,
      main: { id: owner, name: bot?.name ?? owner, role: bot?.role ?? null, sessionId: rt.chatOf?.(owner) ?? owner },
      items: view.items.map(item => {
        const id = item.role === 'chief' ? 'main' : item.role
        const items = work[id] ?? []
        return { id, ...item, state: items.length > 0 ? 'working' : 'ready', work: items,
          ...(item.tasks === undefined ? {} : { tasks: item.tasks.map(resolve) }) }
      }),
    }
  }

  function launch(ticket, attempt, parentSignal) {
    const controller = new AbortController()
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
    const finished = Promise.resolve().then(() => execute(ticket, attempt, signal)).catch(error => {
      rt.warn('engineering: could not settle %s: %s', ticket.id, error)
    }).finally(() => {
      if (active.get(recordKey(ticket))?.runId === attempt.runId) active.delete(recordKey(ticket))
    })
    active.set(recordKey(ticket), { runId: attempt.runId, work: attempt.work, controller, finished })
    return finished
  }

  const workRoleOf = attempt => attempt.adopt !== undefined ? 'verifier' : 'implementer'

  // The work one attempt is for. A standalone Ticket is the Implementer's work for
  // Chief, hung under a work the user asked Chief for, so Chief shows that it waits.
  // A batch member is the Implementer's work for the Merger, under the batch's work.
  function openAttemptWork(ticket, attempt) {
    const role = workRoleOf(attempt)
    const doer = attempt.bots?.[role]
    if (doer === undefined || typeof rt.openWork !== 'function') return undefined
    attempt.workRole = role
    const work = attempt.runId
    const from = attempt.workFrom ?? ticket.owner
    if (attempt.workParent !== undefined) {
      if (rt.state?.works?.[attempt.workParent] !== undefined) {
        rt.openWork(work, { from, to: doer, parent: attempt.workParent, name: `${ticket.id} #${attempt.number}` })
      }
      return work
    }
    const parent = `${work}:ticket`
    rt.openWork(parent, { to: ticket.owner, name: ticket.id })
    rt.openWork(work, { from: ticket.owner, to: doer, parent, name: `${ticket.id} #${attempt.number}` })
    attempt.workParent = parent
    return work
  }

  // Each axis settles while the Bot that handed it off still owns the parent work.
  function openReviewWorks(attempt) {
    if (attempt.work === undefined || typeof rt.openWork !== 'function' || rt.state?.works === undefined) return undefined
    const from = rt.state.works[attempt.work]?.to
    if (from === undefined) return undefined
    const works = {}
    for (const role of REVIEW_AXES) {
      if (attempt.reviews?.[role]) continue
      const to = attempt.bots?.[role]
      if (to === undefined) continue
      const id = `${attempt.work}:${role}`
      rt.openWork(id, { from, to, parent: attempt.work, name: role === 'standards' ? 'Standards' : 'Spec' })
      works[role] = id
    }
    attempt.reviewWorks = works
    return works
  }

  function settleReviewWork(attempt, works, role, text) {
    const id = works?.[role]
    if (id === undefined || rt.state?.works?.[id] === undefined) return
    const name = rt.botOf(attempt.bots?.[role])?.name ?? role
    rt.closeWork?.(id, name, String(text ?? ''))
    // The result is read by the Host now, not by a later turn of the Implementer.
    if (rt.state?.works?.[attempt.work] !== undefined) rt.takenWork?.(attempt.work, id)
  }

  // A durable receipt can outlive the process or already be in the native inbox.
  // Keep the wait open until delivery succeeds or the pair ledger confirms it.
  async function settleWork(item, owner, fromId, text, persist, { reply, closeParent, label }) {
    const works = rt.state?.works
    const { work, workParent: parent } = item
    if (works === undefined || work === undefined || typeof rt.closeWork !== 'function') return
    if (reply && item.receipt === undefined && works[work] !== undefined
      && fromId !== undefined && rt.botOf(owner) !== undefined) {
      item.receipt = { at: Date.now(), exchangeId: randomUUID(), to: owner, from: fromId }
      await persist()
    }
    const receipt = item.receipt
    if (receipt !== undefined && receipt.deliveredAt === undefined) {
      const delivered = rt.exchangesOf?.(receipt.from, receipt.to).some(entry => entry.id === receipt.exchangeId)
      if (!delivered) {
        const chat = rt.chatOf?.(owner)
        if (chat !== undefined && rt.unreadOf?.(chat).some(entry => entry.exchangeId === receipt.exchangeId)) return
        try {
          await rt.deliver({ fromId: receipt.from, toId: receipt.to, role: 'reply', replyTo: work, exchangeId: receipt.exchangeId,
            text: `Engineering ${label} settled. Report the verified state to the user.\n${text}` })
        } catch (error) {
          rt.warn('engineering: a receipt was not delivered: %s', error)
          return
        }
      }
      receipt.deliveredAt = Date.now()
      await persist()
    }
    const name = rt.botOf(fromId)?.name ?? 'Engineering'
    if (works[work] !== undefined) rt.closeWork(work, name, text)
    if (parent !== undefined && works[parent] !== undefined) {
      if (closeParent) rt.closeWork(parent, name, text)
      else rt.takenWork?.(parent, work)
    }
  }

  function settleAttemptWork(ticket, attempt, text, reply = true) {
    const standalone = ticket.batch === undefined
    return settleWork(attempt, ticket.owner, attempt.bots?.[workRoleOf(attempt)], text, () => save(ticket),
      { reply: standalone && reply, closeParent: standalone, label: 'Ticket' })
  }

  // The batch's own work, held by the Merger and waited on by Chief.
  const batchParentId = id => `batch:${id}`
  const batchWorkId = id => `batch:${id}:merge`
  function openBatchWork(batch, roster) {
    if (roster === undefined || batch.bots?.merger === undefined || typeof rt.openWork !== 'function') return
    const work = batchWorkId(recordKey(batch))
    if (rt.state?.works?.[work] !== undefined) return
    const parent = batchParentId(recordKey(batch))
    rt.openWork(parent, { to: batch.owner, name: batch.id })
    rt.openWork(work, { from: batch.owner, to: batch.bots.merger, parent, name: batch.id })
    batch.work = work
    batch.workParent = parent
  }
  function settleBatchWork(batch, text, persist, reply = true) {
    return settleWork(batch, batch.owner, batch.bots?.merger, text, persist,
      { reply, closeParent: true, label: 'Spec' })
  }

  function ticketTask(ticket, attempt, prior, role) {
    const task = { kind: ticket.batch === undefined ? 'ticket' : 'batch', id: ticket.id, owner: ticket.owner,
      attempt: attempt.number, role, ...(attempt.work === undefined ? {} : { work: attempt.work }) }
    const { continuation } = attempt
    const resumeRole = continuation?.reviewCommit ? REVIEW_AXES.includes(role) && !prior.reviews?.[role] : role === workRoleOf(attempt)
    const sessionId = prior?.sessions?.[role]
    if (continuation && resumeRole && sessionId && prior.bots?.[role] && prior.bots[role] === attempt.bots?.[role]) {
      task.resume = { sessionId, attempt: prior.number }
    }
    return task
  }

  async function retainedReview(project, base, prior, signal) {
    if (prior.adopt) {
      const saved = await openAdoptedCheckout(project, base, prior.checkout, prior.candidate, signal, prior.worktree)
      return () => saved.verifyUnchanged()
    }
    const saved = await openRetainedCheckout(project, base, { path: prior.worktree, branch: prior.branch }, signal)
    return () => saved.verifyCandidate(prior.candidate)
  }

  async function execute(ticket, attempt, signal) {
    const directory = join(root, recordKey(ticket), `attempt-${attempt.number}`)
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
    const recordSkill = (role, entry) => {
      if (typeof entry?.name !== 'string') return false
      attempt.skills ??= []
      if (attempt.skills.some(item => item.role === role && item.name === entry.name
        && item.result === entry.result && item.session === entry.session)) return false
      attempt.skills.push({ role, name: entry.name, result: entry.result, session: entry.session })
      return true
    }
    const saveSkill = (role, entry) => {
      if (!recordSkill(role, entry)) return
      void persist().catch(error => rt.warn('engineering: could not save a Skill load for %s: %s', ticket.id, error))
    }
    const evidence = (name, content) => atomicWrite(join(directory, name), content)
    const recordSessionResult = async (role, file, result) => {
      const text = typeof result === 'string' ? result : result?.text ?? ''
      const commands = typeof result === 'string' ? [] : result?.commands ?? []
      const skills = typeof result === 'string' ? [] : result?.skills ?? []
      const verification = typeof result === 'string' ? '' : result?.verification ?? ''
      await evidence(file, `${text}\n`)
      await evidence('verification.md', `${verification}\n`)
      await evidence('verification.json', `${JSON.stringify(verificationRecord(commands, skills), null, 2)}\n`)
      attempt.checks = commandChecks(commands)
      for (const entry of skills) recordSkill(role, entry)
      attempt.verification = verification
      attempt.endReason = 'completed'
      attempt.progress = { ...attempt.progress, phase: 'completed', elapsedMs: result.durationMs,
        budgetMs: result.budgetMs, updatedAt: Date.now() }
      attempt.finishedAt = Date.now()
      return { commands, verification }
    }
    const base = attempt.base ?? ticket.base
    const continuation = attempt.continuation
    const adoption = attempt.adopt
    const recordConfig = (role, config) => {
      attempt.config = { ...attempt.config, [role]: { ...attempt.config?.[role], ...config } }
      void persist().catch(error => rt.warn('engineering: could not save the task config for %s: %s', ticket.id, error))
    }
    // The Bot each role works as in this attempt, when the project has a roster.
    const botOf = (role) => {
      const id = attempt.bots?.[role]
      return id === undefined ? undefined : rt.botOf(id)
    }
    const requireBot = (role, label) => {
      if (attempt.bots?.[role] === undefined) return undefined
      const bot = botOf(role)
      if (bot === undefined) throw new Error(`The ${label} Bot of this attempt is no longer on the team. Prepare the project roster and start a new attempt.`)
      return bot
    }
    const prior = ticket.attempts.at(-2)
    const taskOf = role => ticketTask(ticket, attempt, prior, role)
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const standardsPath = join(directory, 'base-standards.md')
      if (base.standards) await evidence('base-standards.md', `${base.standards}\n`)
      const standardsText = base.standards
        ? `Pinned repository standards\n${promptEvidence(base.standards, standardsPath)}`
        : 'No repository standards file was present in the pinned commit.'
      const priorFindings = prior === undefined ? '' : `\nPrevious attempt to address\n${JSON.stringify({ reviews: prior.reviews, error: prior.error, integration: attempt.retryReason })}`
      let verification = ''
      let candidate
      let reviewerCwd
      let verifyCandidate
      if (continuation?.reviewCommit) {
        // Only the missing verdict is new. The earlier evidence still belongs to
        // the original attempt and can only be used on that exact, clean tree.
        reviewerCwd = prior.worktree
        verifyCandidate = await retainedReview(ticket.project, base, prior, signal)
        await verifyCandidate()
        candidate = await manualCandidate(ticket.project.repo, base.commit, prior.candidate,
          { branch: prior.branch, worktree: reviewerCwd }, signal)
        verification = prior.verification
        attempt.verification = verification
        attempt.checks = prior.checks
        attempt.verificationCommit = prior.verificationCommit
        attempt.verificationFrom = prior.verificationFrom ?? prior.number
        attempt.reviews = { ...prior.reviews }
        for (const role of [workRoleOf(attempt), ...Object.keys(attempt.reviews)]) {
          if (prior.sessions?.[role]) attempt.sessions[role] = prior.sessions[role]
          if (prior.config?.[role]) recordConfig(role, prior.config[role])
          if (prior.bots?.[role]) attempt.bots[role] = prior.bots[role]
        }
        await evidence('verification.md', `From attempt ${attempt.verificationFrom} on ${prior.candidate}\n\n${verification}\n`)
      } else if (adoption !== undefined) {
        const source = await manualCandidate(ticket.project.repo, base.commit, adoption.commit,
          { branch: adoption.branch, worktree: adoption.worktree }, signal)
        const adopted = await openAdoptedCheckout(ticket.project, base, attempt.checkout, adoption.commit, signal, continuation?.worktree)
        reviewerCwd = adopted.path
        attempt.worktree = adopted.path
        attempt.stage = 'verification'
        attempt.progress = { startedAt: Date.now(), updatedAt: Date.now() }
        await persist()
        await evidence('source.md', [
          `Manual completion ${source.commit}`,
          `Base ${base.commit}`,
          `Source branch ${source.branch ?? 'not supplied'}`,
          `Source branch tip ${source.branchTip ?? 'not recorded'}`,
          `Source worktree ${source.worktree ?? 'not supplied'}`,
          `Local branches at the completion: ${source.branches.join(', ') || 'none'}`,
          `Diff bytes ${source.diff.length}`,
        ].join('\n') + '\n')
        const verifierBot = requireBot('verifier', 'Verifier')
        const verifier = await runSession({
          title: `${ticket.id} Verifier`, cwd: adopted.path, route: attempt.route, role: 'verify',
          record: recordSession('verifier'), signal,
          ...(verifierBot === undefined ? {} : { bot: verifierBot, task: taskOf('verifier') }),
          onConfig: config => recordConfig('verifier', config),
          onSkill: entry => saveSkill('verifier', entry),
          budgetMs: rt.config.engineering?.verifierBudgetMs ?? rt.config.engineering?.implementerBudgetMs,
          heartbeatMs: rt.config.engineering?.verifierHeartbeatMs ?? rt.config.engineering?.implementerHeartbeatMs,
          onProgress: async progress => {
            attempt.progress = { ...attempt.progress, ...progress }
            await persist()
          },
          prompt: [
            'Engineering Verifier. Check a manually finished candidate inside its isolated Git worktree.',
            ...(continuation ? [`Continuing attempt ${continuation.sourceAttempt}. Run the checks again on this fixed SHA and report only the new results.`] : []),
            'Use the verify-candidate Skill to choose project checks and report their real results on the fixed SHA. Keep tracked files and branches intact.',
            ...(verifierBot === undefined ? [] : [`You work as ${verifierBot.name}.`]),
            `Approved base ${base.commit}\nManual candidate ${source.commit}`,
            `Source provenance\n${JSON.stringify({ branch: source.branch, branchTip: source.branchTip, worktree: source.worktree, branches: source.branches })}`,
            standardsText,
            `Approved Spec\n${ticket.spec}`, `Approved Ticket\n${ticket.body}`,
          ].join('\n\n'),
        })
        const result = await recordSessionResult('verifier', 'verifier.md', verifier)
        verification = result.verification
        await adopted.verifyUnchanged()
        const checks = result.commands.filter(entry => entry.status !== 'stopped')
        if (checks.length > 0) attempt.verificationCommit = source.commit
        const notOk = checks.filter(entry => entry.status !== 'ok')
        if (checks.length === 0) {
          attempt.error = 'The manual completion has no project verification command. The candidate is available for a delivery decision.'
        } else if (notOk.length > 0) {
          attempt.error = `The manual completion did not pass the project verification: ${notOk.length} of ${checks.length} check(s) were not ok. See attempt-${attempt.number}/verification.md.`
        }
        candidate = { commit: source.commit, diff: source.diff }
        verifyCandidate = () => adopted.verifyUnchanged()
      } else {
        const checkout = continuation === undefined
          ? await openCheckout(ticket.project, base, `${ticket.id}-${attempt.runId}`, signal)
          : await openRetainedCheckout(ticket.project, base, { path: attempt.worktree, branch: attempt.branch }, signal)
        reviewerCwd = checkout.path
        attempt.worktree = checkout.path
        attempt.branch = checkout.branch
        attempt.checkout = checkout.name
        attempt.stage = 'implementation'
        attempt.progress = { startedAt: Date.now(), updatedAt: Date.now() }
        await persist()

        const retainedText = continuation === undefined ? '' : [
          `Continuing attempt ${continuation.sourceAttempt} (${continuation.sourceStatus ?? 'unknown'}) in its retained worktree.`,
          `The retained worktree had ${continuation.retainedFileCount} changed file(s) when this continuation started.`,
          continuation.rerunVerification
            ? 'The retained attempt has no recorded verification. Re-run the project verification commands before finishing.'
            : 'Re-run the project verification commands for this attempt before finishing.',
        ].join('\n')
        const implementerBot = requireBot('implementer', 'Implementer')
        const implResult = await runSession({
          title: `${ticket.id} Implementer`, cwd: checkout.path, route: attempt.route, role: 'implement',
          record: recordSession('implementer'), signal,
          ...(implementerBot === undefined ? {} : { bot: implementerBot, task: taskOf('implementer') }),
          onConfig: config => recordConfig('implementer', config),
          onSkill: entry => saveSkill('implementer', entry),
          budgetMs: rt.config.engineering?.implementerBudgetMs,
          heartbeatMs: rt.config.engineering?.implementerHeartbeatMs,
          onProgress: async progress => {
            attempt.progress = { ...attempt.progress, ...progress }
            await persist()
          },
          prompt: [
            'Engineering Implementer. Work only on this Ticket inside your isolated Git worktree.',
            'Use the implement Skill for the assigned scope. Select supporting Skills such as tdd when the change warrants them. Use the standard file, search, and sandboxed bash tools to change project files and run project checks.',
            'Leave changes in the worktree or commit on this branch. The Host checks the worktree and creates a commit if needed.',
            'If leaving changes for the Host, include two plain lines in your report for the public Git log: "Git subject: <short imperative change>" and "Git reason: <why it matters>". Follow project conventions. Omit personal data, paths, raw prompts and logs.',
            ...(implementerBot === undefined ? [] : [`You work as ${implementerBot.name}.`]),
            retainedText,
            standardsText,
            `Approved Spec\n${ticket.spec}`, `Approved Ticket\n${ticket.body}`, priorFindings,
          ].filter(Boolean).join('\n\n'),
        })
        const result = await recordSessionResult('implementer', 'implementer.md', implResult)
        verification = result.verification
        if (continuation !== undefined && result.commands.length === 0) {
          throw new Error('A resumed attempt needs project verification evidence; the Implementer recorded no verification command.')
        }
        const unfinished = result.commands.filter(entry => entry.status === 'unknown' || entry.status === 'aborted')
        if (unfinished.length > 0) {
          throw new Error(`The Implementer ended with ${unfinished.length} verification command(s) still running or stopped; the Ticket cannot be delivered from partial evidence.`)
        }

        candidate = await checkout.commit(candidateMessage(ticket.id, implResult?.text))
        verifyCandidate = () => checkout.verifyCandidate(candidate.commit)
      }

      attempt.candidate = candidate.commit
      attempt.stage = 'verification'
      await evidence('candidate.diff', candidate.diff)
      await persist()
      await verifyCandidate()

      if (attempt.error === undefined && wantsReview(ticket)) {
        attempt.stage = 'review'
        await persist()
        // The Implementer hands the two review axes on, as its own work: the worktree
        // waits for both, one axis can settle while the other reads, and each reply
        // comes back under the same Ticket.
        const reviewWorks = openReviewWorks(attempt)
        await reviewPair(runSession, { title: ticket.id, cwd: reviewerCwd, route: attempt.route, signal,
          base, commit: candidate.commit, diff: candidate.diff, verification, completed: attempt.reviews,
          diffPath: join(directory, 'candidate.diff'), standardsPath,
          scope: `Approved Spec\n${ticket.spec}\n\nApproved Ticket\n${ticket.body}`,
          record: (role, id) => recordSession(role)(id),
          onSkill: saveSkill,
          onConfig: (role, config) => recordConfig(role, config),
          botFor: role => requireBot(role, role === 'standards' ? 'Standards' : 'Spec'),
          taskFor: role => taskOf(role),
          onAxis: (role, text) => settleReviewWork(attempt, reviewWorks, role, text),
          store: async (role, text) => {
            await evidence(`${role}.md`, `${text}\n`)
            attempt.reviews[role] = reviewResult(text)
            await persist()
          },
        })
        await verifyCandidate()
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
        await evidence(adoption === undefined ? 'implementer.md' : 'verifier.md',
          `The ${adoption === undefined ? 'Implementer' : 'Verifier'} did not return a final answer.\nEnd reason: ${endReason}\n`)
        await evidence('verification.md', `${failureEvidence.verification}\n`)
        await evidence('verification.json', `${JSON.stringify(verificationRecord(failureEvidence.commands, failureEvidence.skills), null, 2)}\n`)
        attempt.checks = commandChecks(failureEvidence.commands)
        for (const entry of failureEvidence.skills ?? []) recordSkill(adoption === undefined ? 'implementer' : 'verifier', entry)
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
    // Build the receipt before the final save so the settle message is ready
    // the moment the recorded state becomes visible. A receipt failure must not
    // keep the settled attempt out of the state file.
    let receipt
    if (!closing) {
      try {
        receipt = await report(ticket)
      } catch (error) {
        rt.warn('engineering: could not build the receipt for %s: %s', ticket.id, error)
        receipt = JSON.stringify({ id: ticket.id, attempt: attempt.number, status: attempt.status, error: attempt.error })
      }
    }
    await evidence('config.json', `${JSON.stringify(attempt.config ?? {}, null, 2)}\n`)
      .catch(error => rt.warn('engineering: could not save the task config of %s: %s', ticket.id, error))
    // A merge or rework prompted by the reply must see the settlement's last save.
    await inOrder(commands, ticket.id, async () => {
      try {
        await persist()
        if (receipt === undefined) return
        if (attempt.work === undefined) {
          if (ticket.batch === undefined) await rt.deliver({ toId: ticket.owner, fromName: 'Engineering Harness', role: 'reply',
            recordExchange: false, exchangeId: attempt.runId, text: `Engineering Ticket settled. Report the verified state to the user.\n${receipt}` })
        } else {
          await settleAttemptWork(ticket, attempt, receipt)
        }
      } finally {
        if (active.get(recordKey(ticket))?.runId === attempt.runId) active.delete(recordKey(ticket))
      }
    })
  }

  async function archiveSessions(sessions) {
    let changed = false
    await Promise.all(Object.values(sessions ?? {}).map(async id => {
      const task = rt.taskOf?.(id)?.task
      if (task?.status === 'running') {
        task.status = 'interrupted'
        task.settledAt = Date.now()
        changed = true
      }
      try { await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true }) } catch (error) {
        rt.warn('engineering: could not archive interrupted Session %s: %s', id, error)
      }
    }))
    if (changed) await rt.save()
  }

  // Only an explicitly confirmed resume can reopen a stopped task for formal work.
  // The attempt is interrupted, its Sessions are archived, and the work it was doing
  // is closed so the next Chief turn can report the interruption from the Ticket.
  async function reconcileTicket(current) {
    const previous = current?.attempts.at(-1)
    if (previous === undefined || active.has(recordKey(current))
      || closing || rt.readOnly() !== undefined || !rt.ownsHomeLock()) return current
    if (previous.status === 'running') {
      previous.status = 'interrupted'
      previous.error = 'The previous Host stopped before recording the outcome of this attempt.'
      await save(current)
      await archiveSessions(previous.sessions)
      for (const role of Object.keys(previous.reviewWorks ?? {})) {
        settleReviewWork(previous, previous.reviewWorks, role, `The attempt was interrupted before the ${role} review finished.`)
      }
    }
    const works = rt.state?.works
    if (previous.work !== undefined && (works?.[previous.work] !== undefined
      || works?.[previous.workParent] !== undefined
      || (previous.receipt !== undefined && previous.receipt.deliveredAt === undefined))) {
      let receipt
      try { receipt = await report(current) } catch (error) {
        rt.warn('engineering: could not build the interrupted receipt for %s: %s', current.id, error)
        receipt = JSON.stringify({ id: current.id, attempt: previous.number, status: previous.status, error: previous.error })
      }
      await settleAttemptWork(current, previous, receipt, previous.status !== 'interrupted')
    }
    return current
  }

  async function initializeTicket(input) {
    const ticket = await records.allocate(input)
    const directory = join(root, recordKey(ticket))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await atomicWrite(join(directory, 'spec.md'), `${ticket.spec}\n`)
    await atomicWrite(join(directory, 'ticket.md'), `${ticket.body}\n`)
    return { ...ticket, attempts: [] }
  }

  async function begin(ticket, route, signal, options = {}) {
    signal.throwIfAborted()
    const attempt = { number: ticket.attempts.length + 1, runId: randomUUID(), status: 'running', stage: 'implementation',
      route, checks: {}, sessions: {}, skills: [], reviews: {}, ...options }
    // The real Bots this attempt works as, prepared before any Session opens.
    const project = await projectOfTicket(ticket.owner, ticket.project, signal)
    const roster = await rosterFor(ticket.owner, project, { create: true })
    if (roster !== undefined) {
      const prior = ticket.attempts.at(-1)
      const roles = attempt.continuation?.reviewCommit
        ? REVIEW_AXES.filter(role => !prior.reviews?.[role])
        : [workRoleOf(attempt), ...(wantsReview(ticket) ? REVIEW_AXES : [])]
      await checkRoles(ticket.owner, roster, roles)
      attempt.bots = roleBots(ticket.owner, roster)
      // Reject stale or busy conversations before adding an attempt, then check again when opening it.
      for (const role of roles) {
        const task = ticketTask(ticket, attempt, prior, role)
        if (task.resume) runSession.checkResume(attempt.bots[role], task, prior.worktree)
      }
      if (ticket.batch !== undefined) {
        const batchWork = ticket.batchWork ?? batchWorkId(ticket.batch)
        if (rt.state?.works?.[batchWork] !== undefined && attempt.bots.merger !== undefined) {
          attempt.workParent = batchWork
          attempt.workFrom = attempt.bots.merger
        }
      }
      attempt.work = openAttemptWork(ticket, attempt)
    }
    ticket.attempts.push(attempt)
    await save(ticket)
    return { finished: launch(ticket, attempt, ticket.batch === undefined ? undefined : signal) }
  }

  function readMember(batch, id, reconcile) {
    const read = async () => {
      const ticket = await find(id, batch.project)
      const wasActive = ticket && active.has(recordKey(ticket))
      if (ticket && (ticket.batch !== batch.id || ticket.owner !== batch.owner)) throw new Error('A batch Ticket id is already in use.')
      if (reconcile && !wasActive) await reconcileTicket(ticket)
      return ticket
    }
    return reconcile ? inOrder(commands, id, read) : read()
  }

  async function continuationOptions(current, previous, signal) {
    const sourceBase = previous.base ?? current.base
    const continuation = {
      sourceAttempt: previous.number, sourceRunId: previous.runId ?? null,
      sourceStatus: previous.status, sourceError: previous.error,
    }
    if (['failed', 'interrupted'].includes(previous.status) && previous.stage === 'review'
        && previous.candidate && previous.worktree && previous.verification !== undefined) {
      const verify = await retainedReview(current.project, sourceBase, previous, signal)
      await verify()
      return {
        base: sourceBase, stage: 'review', worktree: previous.worktree, branch: previous.branch,
        checkout: previous.checkout, adopt: previous.adopt, continuation: { ...continuation, reviewCommit: previous.candidate },
      }
    }
    if (previous.adopt !== undefined && (previous.status !== 'delivered' || previous.error !== undefined)) {
      const retained = previous.worktree && previous.checkout && previous.sessions?.verifier
      if (retained) {
        await openAdoptedCheckout(current.project, sourceBase, previous.checkout, previous.adopt.commit, signal, previous.worktree)
        continuation.worktree = previous.worktree
      }
      return {
        base: sourceBase, stage: 'verification', checkout: retained ? previous.checkout : `adopt-${randomUUID()}`,
        adopt: previous.adopt, continuation,
      }
    }
    if (previous.status === 'delivered') throw new Error('The Ticket already has a delivered candidate.')
    if (!previous.worktree) throw new Error(`Attempt ${previous.number} has no retained worktree to continue.`)
    const retained = await openRetainedCheckout(current.project, sourceBase,
      { path: previous.worktree, branch: previous.branch }, signal)
    const changed = await retained.changes()
    const evidence = {}
    for (const name of ['implementer.md', 'verification.md', 'verification.json', 'candidate.diff']) {
      evidence[name] = await exists(join(root, recordKey(current), `attempt-${previous.number}`, name))
    }
    return {
      base: sourceBase,
      worktree: retained.path,
      branch: retained.branch,
      checkout: retained.name,
      continuation: {
        ...continuation,
        worktree: retained.path,
        branch: retained.branch,
        retainedFileCount: changed.length,
        retainedFiles: changed.slice(0, 50),
        evidence,
        rerunVerification: evidence['verification.md'] !== true,
      },
    }
  }

  function beginMember(batch, member, base, signal, retry) {
    return inOrder(commands, member.id, async () => {
      let ticket = await readMember(batch, member.id)
      if (ticket && active.has(recordKey(ticket))) throw new Error('The batch Ticket is already running.')
      if (!ticket) {
        ticket = await initializeTicket({ id: member.id, batch: batch.id, batchWork: batch.work, owner: batch.owner,
          project: { ...batch.project }, base, spec: batch.spec, body: member.ticket, review: member.review })
      }
      if (retry?.resume) {
        const last = ticket.attempts.at(-1)
        if (last?.number !== retry.attempt || !['failed', 'interrupted'].includes(last.status)) {
          throw new Error('The selected batch Ticket is no longer at the interrupted attempt.')
        }
        return begin(ticket, batch.route, signal, await continuationOptions(ticket, last, signal))
      }
      return begin(ticket, batch.route, signal, { base, retryReason: retry?.reason })
    })
  }

  async function mergeTicketCore({ owner, id, repo, confirm, expectedCommit, targetBranch, acceptEvidenceFor }, signal) {
    const project = await resolveProject(owner, signal)
    checkSelectedProject(project, repo)
    const current = await find(id, project)
    const wasActive = current && active.has(recordKey(current))
    if (!current) throw new Error('No engineering Ticket with that id.')
    if (current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
    if (!wasActive) await reconcileTicket(current)
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (current.batch) throw new Error('Use engineering_spec to merge this batch Ticket.')
    if (confirm !== true) throw new Error('Merging a delivered Ticket requires explicit confirmation (confirm: true).')
    const last = current.attempts.at(-1)
    if (!last?.candidate || !['delivered', 'rework'].includes(last.status)) {
      throw new Error('Merge requires a delivered Ticket or an explicitly accepted rework candidate.')
    }
    checkMergeApproval(expectedCommit, last.candidate)
    if (current.merge?.mergeCommit) return current
    if (acceptEvidenceFor !== undefined && acceptEvidenceFor !== last.candidate) {
      throw new Error('Acceptance must name the exact candidate in the current Ticket receipt.')
    }
    const delivery = await deliveryOf(current, signal)
    const accepted = delivery.state === 'blocked' && !delivery.moved && acceptEvidenceFor === last.candidate
    if (delivery.state !== 'ready' && !accepted) {
      throw new Error(delivery.reason ?? 'The Ticket is not ready for delivery.')
    }
    // The delivered attempt may have started from a newer base than the Ticket's
    // original base; merge, clean up, and report from that same attempt base.
    const base = last.base ?? current.base
    const result = await mergeDelivered(current.project.repo, { branch: last.branch, commit: last.candidate, base, targetBranch, subject: `Merge ticket ${current.id}` }, signal)
    await removeTicketCheckout(current.project, base, last.checkout ?? `${current.id}-${last.runId}`, last.candidate)
      .catch(error => rt.warn('engineering: could not clean merged Ticket %s: %s', current.id, error))
    current.merge = { ...result, ...(base?.commit ? { base: base.commit } : {}), mergedAt: Date.now() }
    if (accepted) {
      current.merge.acceptedEvidence = { candidate: last.candidate, missing: delivery.missing,
        verification: delivery.verification, axes: delivery.axes }
      last.status = 'delivered'
      last.stage = 'delivered'
    }
    await save(current)
    return current
  }

  async function handle(args, exec, owner) {
    if (args.action === 'merge') return report(await mergeTicketCore({ owner, id: args.id, confirm: args.confirm,
      expectedCommit: args.expectedCommit, targetBranch: args.targetBranch, acceptEvidenceFor: args.acceptEvidenceFor }, exec.signal))
    const project = await resolveProject(owner, exec.signal)
    const current = await find(args.id, project)
    const wasActive = current && active.has(recordKey(current))
    if (current && current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
    if (!wasActive) await reconcileTicket(current)
    const previous = current?.attempts.at(-1)
    if (args.action === 'status') return current ? report(current) : 'No engineering Ticket with that id.'
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (current?.batch || (args.action === 'start' && await specs.reserved(args.id, project))) throw new Error('Use engineering_spec to change this batch Ticket.')
    if (args.action === 'retro') {
      if (current?.attempts.at(-1).status !== 'delivered') throw new Error('Retro requires a delivered Ticket.')
      await atomicWrite(join(root, recordKey(current), 'retro.md'), `${requiredText(args.text, 'Retro')}\n`)
      current.retro = true
      await save(current)
      return report(current)
    }
    if (args.action === 'start' && current) {
      if (current.spec !== requiredText(args.spec, 'Spec') || current.body !== requiredText(args.ticket, 'Ticket')) {
        throw new Error('This Ticket id was already used for a different Spec or Ticket.')
      }
      if (args.review !== undefined && args.review !== wantsReview(current)) {
        throw new Error('This Ticket id was already used with a different review choice.')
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
    if (args.action === 'resume') {
      if (!current) throw new Error('No engineering Ticket with that id.')
      if (!Number.isSafeInteger(args.attempt) || args.attempt < 1) throw new Error('Resume requires the attempt number from status.')
      const existing = current.attempts.findLast(entry => entry.continuation?.sourceAttempt === args.attempt)
      if (existing) {
        if (existing === previous) return report(current)
        throw new Error(`Attempt ${existing.number} continued attempt ${args.attempt}; attempt ${previous.number} is current.`)
      }
      if (args.confirm !== true) throw new Error('Continuing a retained attempt requires explicit confirmation (confirm: true).')
      if (!previous) throw new Error('No engineering attempt to resume.')
      if (args.attempt !== previous.number) throw new Error(`Attempt ${previous.number} is current. Resume was not started.`)
      if (previous.status === 'running') throw new Error(`Attempt ${previous.number} is still running. Resume was not started.`)
      if (previous.status === 'rework') throw new Error(`Attempt ${previous.number} ended with review findings. Use rework to start from the base.`)
      if (current.merge?.mergeCommit) throw new Error('The Ticket already has a delivered candidate.')
      await begin(current, routeOf(exec), exec.signal, await continuationOptions(current, previous, exec.signal))
      return report(current)
    }
    if (args.action === 'adopt') {
      if (!current) throw new Error('No engineering Ticket with that id.')
      const commit = typeof args.commit === 'string' ? args.commit.trim() : ''
      if (!COMMIT_SHA.test(commit)) throw new Error('Adopt requires the full local commit SHA of the manual completion.')
      const existing = current.attempts.findLast(entry => entry.adopt?.commit === commit)
      if (existing) {
        if (existing === previous) return report(current)
        throw new Error(`That manual completion is already attempt ${existing.number}; attempt ${previous.number} is current.`)
      }
      if (args.confirm !== true) throw new Error('Adopting a manual completion requires explicit confirmation (confirm: true).')
      if (previous?.status === 'running') throw new Error(`Attempt ${previous.number} is still running. Adopt was not started.`)
      // A delivered but unmerged Ticket can take its full final branch tip back
      // through adopt when a commit landed after delivery. The new attempt
      // verifies the new tip and follows the Ticket's review choice.
      let drifted = false
      if (previous?.status === 'delivered') {
        const delivery = await deliveryOf(current, exec.signal)
        if (current.merge?.mergeCommit || delivery.moved !== true) {
          throw new Error('The Ticket already has a delivered candidate. Adopt is only for an unmerged Ticket whose branch moved after delivery.')
        }
        if (commit !== delivery.final) {
          throw new Error('Adopt must name the current final branch tip of this Ticket after a post-review commit.')
        }
        if (args.sourceBranch !== undefined && args.sourceBranch !== previous.branch) {
          throw new Error('The adopt source branch must be the Ticket branch that moved after review.')
        }
        drifted = true
      }
      const source = await manualCandidate(current.project.repo, current.base.commit, commit,
        { branch: args.sourceBranch || (drifted ? previous.branch : undefined),
          worktree: args.sourceWorktree || undefined }, exec.signal)
      if (drifted && source.branchTip !== commit) {
        throw new Error('Adopt the full final branch tip after a post-review commit; an earlier commit would leave the final SHA unreviewed.')
      }
      await begin(current, routeOf(exec), exec.signal, {
        base: current.base,
        stage: 'verification',
        checkout: `adopt-${randomUUID()}`,
        adopt: { commit, base: current.base.commit, branch: source.branch, branchTip: source.branchTip,
          worktree: source.worktree, branches: source.branches },
      })
      return report(current)
    }
    const route = routeOf(exec)
    let ticket = current
    if (!ticket) {
      if (!project) throw new Error('No active engineering project. Register or select a Git repository with engineering_project first.')
      const spec = requiredText(args.spec, 'Spec')
      const body = requiredText(args.ticket, 'Ticket')
      const base = await projectBase(project, exec.signal)
      ticket = await initializeTicket({ id: args.id, owner, project, base, spec, body, review: args.review })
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
      if (args.action === 'register') {
        return JSON.stringify(await registerProject({ owner, repo: args.repo, worktrees: args.worktrees, name: args.name, select: args.select }, exec.signal, exec))
      }
      if (args.action === 'select') {
        return JSON.stringify(await selectProject({ owner, repo: args.repo }, exec))
      }
      return JSON.stringify(await projects.remove({ owner, repo: args.repo }))
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  ctx.tools.register(defineTool({
    name: 'engineering_ticket', description: 'Read the active project overview, start an approved Ticket, check one Ticket, resume the same Bot conversation in its retained worktree or rerun incomplete checks on an adopted SHA, adopt a manually finished local commit, rework a specific attempt, merge a delivered Ticket, or save a delivery retrospective.',
    parameters: {
      action: { type: 'string', enum: ['overview', 'start', 'status', 'resume', 'adopt', 'rework', 'retro', 'merge'], required: true },
      offset: { type: 'integer', description: 'Pass nextOffset to overview for the next page of Ticket history' },
      id: { type: 'string', description: 'Stable lowercase Ticket slug, required for actions other than overview' },
      spec: textParam('Approved Spec Markdown for start'), ticket: textParam('Approved Ticket Markdown for start'),
      review: { type: 'boolean', description: 'Run independent Standards and Spec review for this Ticket (default true for start)' },
      attempt: { type: 'integer', description: 'Attempt number for resume or rework' },
      commit: textParam('Full local commit SHA of the manually finished work for adopt'),
      sourceBranch: textParam('Local branch that proves where the manual completion came from'),
      sourceWorktree: textParam('Registered worktree path that proves where the manual completion came from'),
      text: textParam('Evidence-based retrospective Markdown for retro'),
      confirm: { type: 'boolean', description: 'Explicit user confirmation for merge, resume, or adopt' },
      expectedCommit: textParam('Required for merge. Full candidate SHA the user confirmed, from the Ticket receipt.'),
      acceptEvidenceFor: textParam('Exact unchanged candidate SHA from the current Ticket receipt when the user explicitly accepts its recorded evidence gaps'),
      targetBranch: { type: 'string', description: 'Optional target branch name for merge' },
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Tickets in its own chat.')
      if (args.action === 'overview') return JSON.stringify(await overview(owner, exec.signal, { offset: args.offset }))
      if (typeof args.id !== 'string' || !ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
      const request = () => inOrder(commands, args.id, () => handle(args, exec, owner))
      return args.action === 'start' ? admit(request) : request()
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  const specs = installSpec(rt, { resolveProject, root, ownerOf, routeOf, checkWrite, admit, find, readMember, beginMember, archiveSessions, runSession,
    rosterFor, roleBots, checkRoles, openReviewWorks, settleReviewWork, openBatchWork, settleBatchWork })
  // Waiting on a Bot stays a real wait: the user can give it up from the Bot's own
  // menu, and the attempt whose work that was is cancelled with it.
  ctx.effect(() => {
    const previous = rt.onWorkAbandoned
    rt.onWorkAbandoned = (workId, reason) => {
      previous?.(workId, reason)
      for (const entry of active.values()) if (entry.work === workId) entry.controller.abort()
      specs.cancelWork(workId)
    }
    return () => {
      if (rt.onWorkAbandoned !== undefined && previous === undefined) delete rt.onWorkAbandoned
      else rt.onWorkAbandoned = previous
    }
  }, 'ds-bot: engineering abandoned work')

  async function projectTask(owner, sessionId) {
    const projectState = await projects.listState(owner)
    const roster = projectState.active?.rosters?.[owner]
    const entry = rt.taskOf?.(sessionId)
    if (entry === undefined || roster === undefined || !Object.values(roster.bots ?? {}).includes(entry.botId)) {
      throw new Error('That Session is not an engineering task of this project.')
    }
    return entry.task
  }

  rt.engineering = {
    prepareRosters,
    async recover() {
      if (closing || rt.readOnly() !== undefined || !rt.ownsHomeLock()) return
      await Promise.all((await storedIds(root)).map(id => inOrder(commands, id.split('@')[0], async () => {
        const ticket = await records.read(id)
        if (ticket?.batch === undefined) await reconcileTicket(ticket)
      })))
      await specs.recover()
    },
    state: (owner, signal) => overview(owner, signal, { panel: true }),
    registerProject,
    selectProject,
    removeProject: args => projects.remove(args),
    diff: (args, signal) => diff(args, signal),
    async openTask({ owner, sessionId }) {
      await projectTask(owner, sessionId)
      if (ctx.workspaceRegistry?.archivedSessionIds?.includes(sessionId) || (rt.readOnly() === undefined && rt.ownsHomeLock())) {
        checkWrite()
        await runSession.openTask(sessionId)
      }
      return sessionId
    },
    async taskPage({ owner, sessionId, cursor }) {
      await projectTask(owner, sessionId)
      if (typeof rt.taskPage !== 'function') throw new Error('This Host cannot read a task Session.')
      return rt.taskPage(sessionId, cursor)
    },
    async stopTask({ owner, sessionId }) {
      const task = await projectTask(owner, sessionId)
      checkWrite()
      return task?.status === 'running' && runSession.cancelTask(sessionId)
    },
    async mergeTicket(args, signal) {
      if (typeof args?.id !== 'string' || !ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
      return JSON.parse(await report(await inOrder(commands, args.id, () => mergeTicketCore(args, signal))))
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
