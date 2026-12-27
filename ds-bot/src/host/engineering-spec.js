import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { within } from './folders.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { reviewPair, reviewResult, verificationRecord } from './engineering-sessions.js'
import { checkSelectedProject } from './engineering-root.js'
import { atomicWrite, checkMergeApproval, inOrder, projectRecords, recordedDiff, recordId, recordKey, requiredText, sameProject, storedIds, textParam, ticketId } from './engineering-state.js'
import { advanceIntegration, createIntegration, inspectIntegration, integrationTip, isAncestor,
  mergeDelivered, observeBranch, projectBase, removeTicketCheckout } from './engineering-worktree.js'
import { output } from './tools.js'

export function approvedTickets(input) {
  if (!Array.isArray(input) || !input.length) throw new Error('Approve at least one Ticket for this Spec.')
  const ids = new Set()
  const tickets = input.map(ticket => {
    const { id, blockedBy = [], review = false } = ticket ?? {}
    if (typeof id !== 'string' || !ticketId.test(id)) throw new Error('Use lowercase Ticket slugs of at most 40 characters.')
    if (ids.has(id)) throw new Error(`Duplicate Ticket id ${id}.`)
    ids.add(id)
    if (!Array.isArray(blockedBy) || new Set(blockedBy).size !== blockedBy.length) throw new Error(`Invalid dependencies for ${id}.`)
    if (typeof review !== 'boolean') throw new Error(`Invalid review option for ${id}.`)
    return { id, ticket: requiredText(ticket.ticket, 'Ticket'), blockedBy: [...blockedBy], review }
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
const REVIEW_AXES = ['standards', 'spec']
const reviewRejected = review => REVIEW_AXES.some(role => review?.reviews?.[role]?.verdict === 'rework')
const wantsFinalReview = batch => batch.reviewRequested !== false
const checkedIntegrationCommit = batch => batch.integration?.integrityChecked === true
  && batch.integration.commit === batch.review?.commit ? batch.integration.commit : undefined

function batchEvidence(batch, candidate, moved = false) {
  const verified = !moved && batch.integration?.verificationCommit === candidate && batch.integration.failed === 0
  const axes = Object.fromEntries(REVIEW_AXES.map(role =>
    [role, moved ? 'missing' : batch.review?.reviews?.[role]?.verdict ?? 'missing']))
  const missing = verified ? [] : ['verification']
  if (wantsFinalReview(batch)) missing.push(...REVIEW_AXES.filter(role => axes[role] !== 'pass'))
  return { axes, verification: verified ? 'recorded' : 'missing', missing }
}

function blockForReview(batch) {
  batch.status = 'blocked'
  batch.stage = 'review'
  batch.error = REWORK_REQUIRED
}

const memberSchema = {
  type: 'object', additionalProperties: false,
  properties: { id: { type: 'string', required: true }, ticket: { type: 'string', required: true },
    blockedBy: { type: 'array', items: { type: 'string' } },
    review: { type: 'boolean', description: 'Require separate dual-axis review for this high-risk Ticket.' } },
}

export function installSpec(rt, { project, resolveProject, root, ownerOf, routeOf, checkWrite, admit, find, readMember, beginMember, archiveSessions, runSession,
  rosterFor = async () => undefined, roleBots = () => ({}), checkRoles = () => {},
  openReviewWorks = () => undefined, settleReviewWork = () => {}, openBatchWork = () => {}, settleBatchWork = async () => {},
  onIntegrate }) {
  const { ctx } = rt
  const directory = join(root, '.specs')
  const batches = projectRecords(directory)
  const pathOf = (batch, name) => join(directory, recordKey(batch), name)
  const projectOf = async (owner, signal) => (resolveProject ? await resolveProject(owner, signal) : project)
  async function load(id, project) {
    const state = project ? await batches.find(id, project) : await batches.read(id)
    return state && { ...state, integrated: byTicket(state.integrated), failures: byTicket(state.failures) }
  }
  const active = new Map()
  const commands = new Map()
  let closing = false

  async function save(batch) {
    checkWrite()
    await atomicWrite(pathOf(batch, 'state.json'), `${JSON.stringify(batch, null, 2)}\n`, checkWrite)
  }

  async function manifests(project) {
    const records = await Promise.all((await storedIds(directory)).map(async id => {
      const batch = await load(id)
      if (sameProject(batch, project?.repo)) return batch
    }))
    return records.filter(Boolean)
  }

  const reserved = async (id, project) => (await manifests(project)).some(batch => batch.tickets.some(member => member.id === id))
  function deliveryOf(batch, observed) {
    if (observed.unavailable) return { state: 'blocked', ...observed, reviewRequested: wantsFinalReview(batch) }
    const { tip } = observed
    const candidate = batch.review?.commit
    if (!candidate) return
    const reviewRequested = wantsFinalReview(batch)
    if (batch.merge?.mergeCommit) return { state: 'merged', final: batch.merge.merged ?? candidate, moved: false, reviewRequested }
    if (batch.status === 'running' || batch.status === 'interrupted') return { state: 'pending', reviewRequested }
    const moved = tip !== undefined && candidate !== tip
    const state = !moved && batch.status === 'delivered' ? 'ready' : 'blocked'
    return { state, final: tip ?? candidate, moved, reviewRequested, ...batchEvidence(batch, candidate, moved),
      ...(moved ? { reason: 'The integrated branch moved. Preserve both commits. Agree on the intended change and start a new approved batch with fresh checks if needed.' } : {}) }
  }

  async function details(owner, activeProject, panel, signal) {
    const integrations = new Map()
    const summaries = await Promise.all((await storedIds(directory)).map(id => inOrder(commands, recordId(id), async () => {
      const wasActive = active.has(id)
      const batch = await load(id)
      if (batch?.owner !== owner || !sameProject(batch, activeProject.repo)) return
      if (!wasActive) await recover(batch)
      integrations.set(batch.id, batch.integrated)
      const observed = batch.review?.commit || batch.pending ? await observe(batch, signal) : {}
      const summary = { id: batch.id, status: batch.status, stage: batch.stage, targetBranch: batch.merge?.branch ?? batch.base?.branch,
        delivery: deliveryOf(batch, observed), commit: batch.status === 'delivered' ? batch.review?.commit : undefined,
        ...(batch.merge?.mergeCommit ? { merged: true, merge: batch.merge } : {}) }
      if (!panel) return summary
      return {
        ...summary, branch: batch.branch, integration: batch.integration,
        sessions: batch.review?.sessions ?? {}, bots: batch.bots ?? {}, config: batch.review?.config ?? {},
        reviews: batch.review?.reviews ?? {},
        merge: batch.merge, merged: Boolean(batch.merge?.mergeCommit), error: batch.error,
      }
    })))
    return { batches: summaries.filter(Boolean), integrations }
  }

  async function diff(owner, id, project) {
    const batch = await load(id, project)
    if (!batch || batch.owner !== owner) throw new Error('No Spec with that id here. It may belong to another engineering project.')
    if (batch.status !== 'delivered' || typeof batch.review?.commit !== 'string') {
      throw new Error('A delivery diff is available after the batch is delivered.')
    }
    const evidence = batch.review.evidence
    const file = typeof evidence === 'string' && isAbsolute(evidence) ? join(evidence, 'integrated.diff') : undefined
    if (!file || !within(file, root)) throw new Error('No recorded diff for this delivery.')
    return { kind: 'batch', id, sha: batch.review.commit, diff: await recordedDiff(file) }
  }

  async function records(batch, reconcile = false) {
    return new Map(await Promise.all(batch.tickets.map(async ({ id }) => [id, await readMember(batch, id, reconcile)])))
  }

  const tipOf = (batch, signal) => integrationTip(batch.base.repo, batch.branch, signal)
  const includes = (batch, signal) => (before, after) => isAncestor(batch.base.repo, before, after, signal)

  async function observe(batch, signal) {
    if (batch.merge?.mergeCommit) return {}
    return observeBranch(() => tipOf(batch, signal), signal)
  }

  async function report(batch) {
    const current = await records(batch)
    const observed = await observe(batch)
    const { tip } = observed
    return JSON.stringify({ id: batch.id, repo: batch.project?.repo, status: batch.status, stage: batch.stage, branch: batch.branch, base: batch.base.commit,
      targetBranch: batch.merge?.branch ?? batch.base.branch, tip, delivery: deliveryOf(batch, observed), commit: batch.status === 'delivered' ? batch.review?.commit : undefined,
      candidate: checkedIntegrationCommit(batch),
      merge: batch.merge, error: batch.error, reviews: batch.review?.reviews,
      sessions: batch.review?.sessions, bots: batch.bots, config: batch.review?.config, receipt: batch.receipt, integration: batch.integration,
      skills: batch.review?.skills ?? [], reviewRequested: wantsFinalReview(batch), evidence: join(directory, recordKey(batch)),
      tickets: batch.tickets.map(({ id, blockedBy }) => {
        const attempt = current.get(id)?.attempts.at(-1)
        const integrated = batch.integrated[id]
        const failure = batch.failures[id]
        const waitingFor = blockedBy.filter(dependency => !batch.integrated[dependency])
        return { id, attempt: attempt?.number, candidate: attempt?.candidate, commit: integrated?.commit, waitingFor,
          sessions: attempt?.sessions, bots: attempt?.bots, reviews: attempt?.reviews,
          status: integrated ? 'integrated' : failure ? 'blocked' : attempt?.status ?? (waitingFor.length ? 'waiting' : 'queued'),
          error: failure?.error ?? attempt?.error }
      }),
    })
  }

  async function recover(batch) {
    if (closing || active.has(recordKey(batch)) || rt.readOnly() !== undefined || !rt.ownsHomeLock()) return
    const abandoned = batch.status === 'running'
    const rejected = batch.status !== 'delivered' && reviewRejected(batch.review)
    const { tip, unavailable } = batch.pending || rejected ? await observe(batch) : {}
    const reconciled = batch.pending && !unavailable && await reconcileIntegration(batch, tip, includes(batch))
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
      await archiveSessions({ ...batch.review?.sessions, ...(batch.integration?.session === undefined ? {} : { merger: batch.integration.session }) })
      for (const role of Object.keys(batch.reviewWorks ?? {})) {
        settleReviewWork({ work: batch.work, bots: batch.bots }, batch.reviewWorks, role,
          `The batch was interrupted before the ${role} review finished.`)
      }
    }
    // A Host that stopped left the Merger's work open: settle it once, with the
    // recorded outcome, so no Bot waits for a Host that is gone.
    const works = rt.state?.works
    if (batch.work !== undefined && (works?.[batch.work] !== undefined
      || works?.[batch.workParent] !== undefined
      || (batch.receipt !== undefined && batch.receipt.deliveredAt === undefined))) {
      let settled
      try { settled = await report(batch) } catch (error) {
        rt.warn('engineering: could not build the interrupted batch receipt for %s: %s', batch.id, error)
        settled = JSON.stringify({ id: batch.id, status: batch.status, stage: batch.stage, error: batch.error })
      }
      await settleBatchWork(batch, settled, () => save(batch), !abandoned && batch.status !== 'interrupted')
    }
    return needsRework
  }

  async function integrate(batch, member, attempt, signal) {
    const { id } = member
    if (!attempt.candidate) throw new Error('Integration requires a verified candidate commit.')
    for (;;) {
      signal.throwIfAborted()
      const tip = await tipOf(batch, signal)
      if (!tip || !await includes(batch, signal)(batch.base.commit, tip)) throw new Error('The integration branch lost its approved base.')
      const commit = await inspectIntegration(batch.project, batch.base, { tip, candidate: attempt.candidate, ticketId: id, redact: rt.redactSecrets, signal }, async ({ path, commit }) => {
        if (onIntegrate) await onIntegrate({ id, path, commit, attempt })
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
    const prior = batch.review?.commit === tip && batch.integration?.commit === tip && batch.integration.checkout
      ? batch.integration : undefined
    const checkout = prior?.checkout ?? `integration-${randomUUID()}`
    const reviewing = prior !== undefined && prior.verificationCommit === tip && prior.integrityChecked && prior.failed === 0
    const evidence = pathOf(batch, `review-${randomUUID()}`)
    await mkdir(evidence, { mode: 0o700 })
    batch.stage = 'review'
    const previous = reviewing ? batch.review : undefined
    batch.review = { commit: tip, sessions: {}, reviews: {}, skills: [], ...previous, evidence }
    if (previous) batch.review.previousEvidence = previous.previousEvidence ?? previous.evidence
    const taskFor = role => {
      const merger = role === 'merger'
      const task = { kind: 'batch', id: batch.id, owner: batch.owner, role, ...(merger ? { attempt: 1 } : {}) }
      const sessionId = merger ? prior?.session : previous?.sessions[role]
      if (sessionId && rt.taskOf?.(sessionId)?.botId === batch.bots?.[role] && batch.bots?.[role]) {
        task.resume = { sessionId, attempt: task.attempt }
      }
      return task
    }
    await save(batch)
    let writing = Promise.resolve()
    const persist = () => {
      const pending = writing.then(() => save(batch))
      writing = pending.catch(() => {})
      return pending
    }
    const memberVerification = batch.tickets.map(({ id }) => {
      const text = current.get(id)?.attempts.at(-1)?.verification?.trim()
      return `### Ticket ${id}\n${text || 'No shell verification commands recorded.'}`
    }).join('\n\n')

    await inspectIntegration(batch.project, batch.base, { tip, signal, checkout }, async ({ path, commit, diff, verifyUnchanged }) => {
      const patch = await diff()
      const diffPath = join(evidence, 'integrated.diff')
      const standardsPath = join(evidence, 'base-standards.md')
      await atomicWrite(diffPath, patch)
      if (batch.base.standards) await atomicWrite(standardsPath, `${batch.base.standards}\n`)
      await atomicWrite(join(evidence, 'members-verification.md'), `${memberVerification}\n`)
      if (!reviewing) {
        // The Merger's own task: run the project's verification on the integrated SHA
        // in the integration worktree, with its own model and role description. Git
        // writes stay with the Host; the Merger only reads and runs the checks.
        batch.stage = 'verification'
        batch.integration = { commit, at: Date.now(), checkout }
        await save(batch)
        const mergerBot = batch.bots?.merger === undefined ? undefined : rt.botOf(batch.bots.merger)
        const merger = await runSession({
          title: `${batch.id} Merger`, cwd: path, route: batch.route, role: 'verify', signal,
          ...(mergerBot === undefined ? {} : { bot: mergerBot, task: taskFor('merger') }),
          record: async (sessionId) => { batch.integration.session = sessionId; await persist() },
          onConfig: (config) => { batch.integration.config = config; void persist().catch(() => {}) },
          onSkill: (entry) => {
            if (typeof entry?.name !== 'string') return
            batch.integration.skills = [...(batch.integration.skills ?? []), { name: entry.name, result: entry.result, session: entry.session }]
            void persist().catch(() => {})
          },
          budgetMs: rt.config.engineering?.mergerBudgetMs ?? rt.config.engineering?.verifierBudgetMs,
          heartbeatMs: rt.config.engineering?.mergerHeartbeatMs ?? rt.config.engineering?.verifierHeartbeatMs,
          onProgress: async (progress) => { batch.integration.progress = progress; await persist() },
          prompt: [
            'Engineering Merger. The batch is integrated at this commit inside its integration worktree.',
            'Use the verify-candidate Skill to check the combined behavior and report the actual results on this SHA. Keep tracked files and branches intact.',
            ...(mergerBot === undefined ? [] : [`You work as ${mergerBot.name}.`]),
            `Integrated candidate ${commit}`,
            `Approved base ${batch.base.commit}`,
            `Approved Spec\n${batch.spec}`,
            `Approved Tickets\n${batch.tickets.map(member => member.ticket).join('\n\n')}`,
          ].join('\n\n'),
        })
        const commands = typeof merger === 'string' ? [] : merger?.commands ?? []
        const checks = commands.filter(entry => entry.status !== 'stopped')
        const verification = typeof merger === 'string' ? '' : merger?.verification ?? ''
        await atomicWrite(join(evidence, 'merger.md'), `${typeof merger === 'string' ? merger : merger?.text ?? ''}\n`)
        await atomicWrite(join(evidence, 'integrated-verification.md'), `${verification}\n`)
        await atomicWrite(join(evidence, 'integrated-verification.json'),
          `${JSON.stringify(verificationRecord(commands, typeof merger === 'string' ? [] : merger?.skills ?? []), null, 2)}\n`)
        batch.integration.commands = commands.length
        batch.integration.failed = checks.filter(entry => entry.status !== 'ok').length
        batch.integration.verification = verification
        await verifyUnchanged()
        batch.integration.integrityChecked = true
        batch.integration.finishedAt = Date.now()
        if (checks.length > 0) batch.integration.verificationCommit = commit
        await save(batch)
        // No run, or a command that did not pass, means the combined candidate has no
        // recorded verification: the batch cannot be reviewed or delivered from it.
        if (checks.length === 0) {
          batch.status = 'blocked'
          batch.stage = 'integration'
          batch.error = 'The Merger recorded no project verification command for the integrated SHA; delivery needs completed combined evidence.'
          await save(batch)
          return
        }
        if (batch.integration.failed > 0) {
          batch.status = 'blocked'
          batch.stage = 'integration'
          batch.error = `The integrated SHA did not pass the project verification: ${batch.integration.failed} of ${checks.length} check(s) were not ok. See ${join(evidence, 'integrated-verification.md')}.`
          await save(batch)
          return
        }
      }
      const verification = batch.integration.verification
      if (await tipOf(batch, signal) !== tip) throw new Error('The integration branch changed during the combined verification.')
      if (!wantsFinalReview(batch)) return
      // Both axes review the same integrated SHA as the Merger's own sub-work.
      const holder = { work: batch.work, bots: batch.bots, reviews: batch.review.reviews }
      const reviewWorks = openReviewWorks(holder)
      batch.reviewWorks = holder.reviewWorks
      batch.stage = 'review'
      await save(batch)
      await reviewPair(runSession, { title: batch.id, cwd: path, route: batch.route, signal,
        base: batch.base, commit, diff: patch, diffPath, standardsPath, verification, completed: batch.review.reviews,
        scope: `Approved Spec\n${batch.spec}\n\nApproved Tickets\n${batch.tickets.map(member => member.ticket).join('\n\n')}`,
        record: async (role, id) => { batch.review.sessions[role] = id; await persist() },
        botFor: role => (batch.bots?.[role] === undefined ? undefined : rt.botOf(batch.bots[role])),
        taskFor,
        onAxis: (role, text) => settleReviewWork(holder, reviewWorks, role, text),
        onConfig: (role, config) => {
          batch.review.config = { ...batch.review.config, [role]: config }
          void persist().catch(() => {})
        },
        onSkill: async (role, entry) => {
          if (typeof entry?.name !== 'string') return
          batch.review.skills ??= []
          if (batch.review.skills.some(item => item.role === role && item.name === entry.name
            && item.result === entry.result && item.session === entry.session)) return
          batch.review.skills.push({ role, name: entry.name, result: entry.result, session: entry.session })
          await persist()
        },
        store: async (role, text) => {
          await atomicWrite(join(evidence, `${role}.md`), `${text}\n`)
          batch.review.reviews[role] = reviewResult(text)
          await persist()
        },
      })
    })
    if (batch.status === 'blocked') return
    if (wantsFinalReview(batch) && !REVIEW_AXES.every(role => batch.review.reviews[role]?.verdict === 'pass')) {
      blockForReview(batch)
      return
    }
    signal.throwIfAborted()
    if (await tipOf(batch, signal) !== tip) throw new Error('The integration branch changed during final review.')
    batch.status = batch.stage = 'delivered'
  }

  async function cleanDelivered(batch, members) {
    const tip = batch.review.commit
    for (const ticket of members.values()) {
      for (const attempt of ticket.attempts) {
        try {
          if (attempt.status === 'ready' && await includes(batch)(attempt.candidate, tip)) {
            await removeTicketCheckout(ticket.project, attempt.base ?? ticket.base,
              attempt.checkout ?? `${ticket.id}-${attempt.runId}`, attempt.candidate)
          }
        } catch (error) {
          rt.warn('engineering: could not clean delivered Ticket %s: %s', ticket.id, error)
        }
      }
    }
  }

  async function run(batch, signal, exchangeId) {
    const workers = new Map()
    let completed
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
          const { finished } = await beginMember(batch, member, base, signal, batch.retry?.id === id ? batch.retry : undefined)
          workers.set(id, finished.then(() => id))
        }
        if (workers.size) {
          workers.delete(await Promise.race(workers.values()))
          continue
        }
        if (batch.tickets.every(member => batch.integrated[member.id])) {
          await finish(batch, current, signal)
          if (batch.status === 'delivered') completed = current
        } else {
          batch.status = 'blocked'
          batch.error = 'Some Tickets still need rework or depend on an unintegrated Ticket.'
        }
        break
      }
    } catch (error) {
      batch.status = signal.aborted || error?.endReason === 'cancelled' ? 'interrupted' : 'blocked'
      batch.error = errorText(error)
      await Promise.allSettled(workers.values())
    }
    await inOrder(commands, batch.id, async () => {
      try {
        // Persist before cleanup for crash recovery. Keep both under the same
        // command lock so a ready status can immediately be acted on.
        await save(batch)
        if (completed) await cleanDelivered(batch, completed)
        if (closing) return
        let receipt
        try {
          receipt = await report(batch)
        } catch (error) {
          rt.warn('engineering: could not build the receipt for Spec %s: %s', batch.id, error)
          receipt = JSON.stringify({ id: batch.id, status: batch.status, stage: batch.stage, error: batch.error })
        }
        if (batch.bots?.merger !== undefined) await settleBatchWork(batch, receipt, () => save(batch))
        else await rt.deliver({ toId: batch.owner, fromName: 'Engineering Harness', role: 'reply', recordExchange: false, exchangeId,
          text: `Engineering Spec settled. Report its verified state to the user.\n${receipt}` })
      } finally {
        if (active.get(recordKey(batch))?.controller.signal === signal) active.delete(recordKey(batch))
      }
    })
  }

  async function launch(batch) {
    const controller = new AbortController()
    batch.status = 'running'
    batch.stage = 'integration'
    delete batch.error
    delete batch.receipt
    // The Merger Bot owns the batch's integration work for Chief, so the wait, the
    // status and the receipt belong to a real Bot rather than to a nameless runner.
    const roster = await rosterFor(batch.owner, batch.project, { create: true })
    if (roster !== undefined) {
      const reviewers = wantsFinalReview(batch) || batch.tickets.some(ticket => ticket.review) ? REVIEW_AXES : []
      await checkRoles(batch.owner, roster, ['merger', 'implementer', ...reviewers])
      batch.bots = roleBots(batch.owner, roster)
      openBatchWork(batch, roster)
    }
    await save(batch)
    const finished = Promise.resolve().then(() => run(batch, controller.signal, randomUUID()))
      .catch(error => rt.warn('engineering: could not settle Spec %s: %s', batch.id, error))
      .finally(() => {
        if (active.get(recordKey(batch))?.controller === controller) active.delete(recordKey(batch))
      })
    active.set(recordKey(batch), { controller, finished, work: batch.work })
    return report(batch)
  }

  async function start(args, current, owner, exec, activeProject) {
    const spec = requiredText(args.spec, 'Spec')
    const tickets = approvedTickets(args.tickets)
    if (current) {
      if (current.spec !== spec || JSON.stringify(current.tickets) !== JSON.stringify(tickets)) throw new Error('This Spec id was used for a different approved batch.')
      if (args.review !== undefined && args.review !== wantsFinalReview(current)) {
        throw new Error('This Spec id was already used with a different final review choice.')
      }
      return report(current)
    }
    const claims = new Set((await manifests(activeProject)).flatMap(batch => batch.tickets.map(member => member.id)))
    for (const { id } of tickets) {
      if (claims.has(id) || await find(id, activeProject)) throw new Error(`Ticket id ${id} is already in use.`)
    }
    if (!activeProject) throw new Error('No active engineering project. Register or select a Git repository with engineering_project first.')
    const route = routeOf(exec)
    const base = await projectBase(activeProject, exec.signal)
    const batch = await batches.allocate({ id: args.id, owner, project: activeProject, base, route, spec, tickets, reviewRequested: args.review,
      integrated: byTicket(), failures: byTicket(),
      branch: `engineering/spec-${args.id}-${randomUUID()}` })
    await mkdir(join(directory, recordKey(batch)), { recursive: true, mode: 0o700 })
    await atomicWrite(pathOf(batch, 'spec.md'), `${spec}\n`)
    return launch(batch)
  }

  async function merge({ owner, id, repo, confirm, expectedCommit, targetBranch, acceptEvidenceFor }, signal) {
    if (typeof id !== 'string' || !ticketId.test(id)) throw new Error('Use a lowercase Spec slug of at most 40 characters.')
    return inOrder(commands, id, async () => {
      const project = await projectOf(owner, signal)
      checkSelectedProject(project, repo)
      const batch = project && await load(id, project)
      const wasActive = batch && active.has(recordKey(batch))
      if (!batch) throw new Error('No engineering Spec with that id.')
      if (batch.owner !== owner) throw new Error('This Spec belongs to another Main Bot.')
      if (!wasActive) await recover(batch)
      if (closing) throw new Error('The engineering Host is stopping.')
      checkWrite()
      if (wasActive || active.has(recordKey(batch))) throw new Error('This Spec is still running.')
      if (confirm !== true) throw new Error('Merging a delivered Spec batch requires explicit confirmation (confirm: true).')
      const commit = batch.review?.commit
      if (acceptEvidenceFor !== undefined && acceptEvidenceFor !== commit) {
        throw new Error('Acceptance must name the exact integrated candidate in the current Spec receipt.')
      }
      const accepted = batch.status === 'blocked' && commit !== undefined && acceptEvidenceFor === commit
        && checkedIntegrationCommit(batch) === commit
      if ((batch.status !== 'delivered' && !accepted) || !commit) throw new Error('Merge requires a delivered Spec batch or an explicitly accepted integrated candidate.')
      checkMergeApproval(expectedCommit, commit)
      if (batch.merge?.mergeCommit) return report(batch)
      const observed = await observe(batch, signal)
      if (observed.unavailable) throw new Error(observed.reason)
      const result = await mergeDelivered(batch.project.repo, { branch: batch.branch, commit, base: batch.base, targetBranch, subject: 'Merge batch', id: batch.id, redact: rt.redactSecrets }, signal)
      batch.merge = { ...result, mergedAt: Date.now() }
      if (accepted) {
        batch.merge.acceptedEvidence = { candidate: commit, ...batchEvidence(batch, commit), error: batch.error }
        batch.status = batch.stage = 'delivered'
        delete batch.error
      }
      await save(batch)
      return report(batch)
    })
  }

  async function handle(args, exec, owner) {
    const selected = await projectOf(owner, exec.signal)
    await batches.checkActionProject(args, selected, exec.signal)
    const batch = selected && await load(args.id, selected)
    const wasActive = batch && active.has(recordKey(batch))
    if (batch && batch.owner !== owner) throw new Error('This Spec belongs to another Main Bot.')
    const needsRework = batch && !wasActive && await recover(batch)
    if (args.action === 'status') return batch ? report(batch) : 'No engineering Spec with that id.'
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
    if (args.action === 'start') return start(args, batch, owner, exec, selected)
    if (!batch) throw new Error('No engineering Spec with that id.')
    if (wasActive || active.has(recordKey(batch))) throw new Error('This Spec is still running.')
    if (batch.status === 'delivered') throw new Error('This Spec already has a delivered integration commit.')
    if (args.action === 'resume' && needsRework) return report(batch)
    const resumeMember = args.action === 'resume' && args.ticketId !== undefined
    if (args.action === 'rework' || resumeMember) {
      if (resumeMember && args.confirm !== true) throw new Error('Resuming a batch Ticket requires explicit confirmation.')
      if (!batch.tickets.some(member => member.id === args.ticketId)) throw new Error('Select a Ticket from this Spec.')
      const current = await records(batch, true)
      if (batch.retry && batch.retry.id !== args.ticketId && (current.get(batch.retry.id)?.attempts.at(-1).number ?? 0) <= batch.retry.attempt) {
        throw new Error('Resume the recorded Ticket rework before starting another one.')
      }
      const ticket = current.get(args.ticketId)
      const last = ticket?.attempts.at(-1)
      if (!last || !Number.isSafeInteger(args.attempt) || args.attempt !== last.number) {
        throw new Error(`${resumeMember ? 'Resume' : 'Rework'} requires the current attempt${last ? ` (${last.number})` : ''} of this Ticket.`)
      }
      if (resumeMember && (batch.integrated[args.ticketId] || !['failed', 'interrupted'].includes(last.status))) {
        throw new Error('Only a failed or interrupted batch Ticket can resume in its retained worktree.')
      }
      const findings = Object.values(batch.review?.reviews ?? {}).flatMap(review => review.findings)
      if (!batch.failures[args.ticketId] && !['failed', 'rework', 'interrupted'].includes(last.status) && !findings.length) {
        throw new Error('Use resume for a verified candidate or select a Ticket that needs rework.')
      }
      batch.retry = { id: args.ticketId, attempt: last.number, ...(resumeMember ? { resume: true } : {}), reason: batch.failures[args.ticketId]?.error ?? (findings.join('\n') || last.error) }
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
      action: { type: 'string', enum: ['start', 'status', 'rework', 'resume', 'merge'], required: true },
      id: { type: 'string', required: true, description: 'Stable lowercase Spec slug' },
      spec: textParam('Approved Spec for start'), tickets: { type: 'array', items: memberSchema },
      review: { type: 'boolean', description: 'Run independent final review after combined verification (default true for start)' },
      ticketId: textParam('Batch Ticket id for rework or resuming an interrupted member in its Bot conversation'), attempt: { type: 'integer', description: 'Current Ticket attempt for rework or resume' },
      confirm: { type: 'boolean', description: 'Explicit user confirmation for merge or resuming a member' },
      repo: textParam('Exact project root from the intended receipt when changing existing work. Required for merge and for changes to a shared id.'),
      expectedCommit: textParam('Required for merge. Full integrated SHA the user confirmed, from the batch receipt.'),
      acceptEvidenceFor: textParam('Exact integrated SHA for merge when the user explicitly accepts its recorded evidence gaps'),
      targetBranch: { type: 'string', description: 'Optional target branch name for merge' },
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Specs in its own chat.')
      if (!ticketId.test(args.id)) throw new Error('Use a lowercase Spec slug of at most 40 characters.')
      if (args.action === 'merge') return merge({ owner, id: args.id, repo: args.repo, confirm: args.confirm,
        expectedCommit: args.expectedCommit, targetBranch: args.targetBranch, acceptEvidenceFor: args.acceptEvidenceFor }, exec.signal)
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
  async function recoverAll() {
    await Promise.all((await storedIds(directory)).map(id => inOrder(commands, recordId(id), async () => {
      const batch = await load(id)
      if (batch !== undefined) await recover(batch)
    })))
  }

  function cancelWork(work) {
    for (const entry of active.values()) if (entry.work === work) entry.controller.abort()
  }

  return { reserved, details, diff, merge, stop, recover: recoverAll, cancelWork }
}
