import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { openCheckout, projectBase, runNodeTests } from './engineering-worktree.js'
import { reviewResult, sessionRunner } from './engineering-sessions.js'
import { output } from './tools.js'

const MAIN_GUIDANCE = [
  'Lead the engineering project through verified delivery in this chat. Work backward from the user’s goal and acceptance criteria to the next decision or result.',
  'For a project status or next-step question, call engineering_ticket overview. Read the relevant project decisions, local tracker files and current Ticket status before answering. Look up the original confirmation with read_own_chat when the approved scope is unclear.',
  'Choose the Matt workflow that fits the work. Clarify decisions with grill-with-docs. For a bounded change, use one small Ticket. For an unclear larger effort, use wayfinder to expose decisions and prototype when a decision needs observable behavior. Use triage for incoming raw issues and diagnosing-bugs to establish a reproducible failure. Use architecture review for observed structural friction.',
  'For work that spans sessions, turn confirmed decisions into a Spec and split it into testable Tickets. Explain the remaining path, dependencies, decisions the user needs to make and what will count as done. Follow the invocation rules of the relevant Skill.',
  'When a milestone settles, proactively tell the user what is evidenced, the next useful action and why it matters. After a scope correction, check which decisions, Specs or Tickets it affects and use the revised acceptance criteria.',
  'Before engineering_ticket start, present the short Spec and Ticket with explicit acceptance criteria and wait for the user to confirm them. You can keep talking while a run is active. Report delivery when engineering_ticket status or a verified completion receipt confirms it.',
  'For rework, explain the concrete findings and use the current attempt number when the user authorizes it. After delivery, ground any Retro improvement in the run evidence.',
].join('\n')

const ticketId = /^[a-z0-9][a-z0-9-]{0,39}$/
const textParam = description => ({ type: 'string', description })

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 12_000) throw new Error(`${label} must be non-empty and at most 12,000 characters.`)
  return value.trim()
}

async function atomicWrite(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

function testText(result) {
  return result.runs.map(run => [`Command: ${JSON.stringify(run.command)}`, `Exit code: ${run.exitCode}`, '', run.stdout, run.stderr].join('\n')).join('\n')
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
  const configured = rt.config.engineering
  const { ctx } = rt
  const root = join(rt.home, 'engineering')
  if (!configured && !existsSync(root)) return
  // Older Tickets used ordinary DSH Session ids. Keep their Sessions closed too.
  const runSession = sessionRunner(rt, recordedSessions(root, rt.warn))
  if (!configured) return
  const active = new Map()
  const commands = new Map()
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

  async function find(id) {
    try { return JSON.parse(await readFile(join(root, id, 'state.json'), 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  async function overview(owner) {
    const repo = configured.repo
    if (typeof repo !== 'string' || !isAbsolute(repo)) throw new Error('Engineering requires an absolute project path.')
    const entries = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const tickets = []
    let unreadable = 0
    for (const entry of entries) {
      if (!entry.isDirectory() || !ticketId.test(entry.name)) continue
      try {
        const ticket = await find(entry.name)
        if (ticket?.owner !== owner || ticket.project?.repo !== repo) continue
        const attempt = ticket.attempts.at(-1)
        tickets.push({ id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage, candidate: attempt.candidate })
      } catch {
        unreadable += 1
      }
    }
    tickets.sort((left, right) => Number(left.status === 'delivered') - Number(right.status === 'delivered') || left.id.localeCompare(right.id))
    return JSON.stringify({ repo, tracker: join(repo, '.scratch'), tickets: tickets.slice(0, 24),
      ...(tickets.length > 24 ? { remaining: tickets.length - 24 } : {}), ...(unreadable ? { unreadable } : {}) })
  }

  async function save(ticket) {
    checkWrite()
    await atomicWrite(join(root, ticket.id, 'state.json'), `${JSON.stringify(ticket, null, 2)}\n`)
  }

  function report(ticket) {
    const attempt = ticket.attempts.at(-1)
    return JSON.stringify({ id: ticket.id, attempt: attempt.number, status: attempt.status, stage: attempt.stage,
      base: ticket.base.commit, worktree: attempt.worktree, branch: attempt.branch, candidate: attempt.candidate,
      checks: attempt.checks, reviews: attempt.reviews, error: attempt.error,
      evidence: join(root, ticket.id), retro: ticket.retro === true })
  }

  function launch(ticket, attempt) {
    const controller = new AbortController()
    const finished = Promise.resolve().then(() => execute(ticket, attempt, controller.signal)).catch(error => {
      rt.warn('engineering: could not settle %s: %s', ticket.id, error)
    }).finally(() => {
      if (active.get(ticket.id)?.runId === attempt.runId) active.delete(ticket.id)
    })
    active.set(ticket.id, { runId: attempt.runId, controller, finished })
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
    const { sourceFiles, testFiles } = ticket.project
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const checkout = await openCheckout(ticket.project, ticket.base, `${ticket.id}-${attempt.runId}`, signal)
      attempt.worktree = checkout.path
      attempt.branch = checkout.branch
      await persist()
      const test = callSignal => runNodeTests(ctx, checkout.path, testFiles, callSignal ?? signal)
      async function check(name, result) {
        await evidence(`${name}.txt`, testText(result))
        attempt.checks[name] = result.exitCode
        await persist()
      }
      const baseline = await test()
      await check('baseline', baseline)
      if (!baseline.passed) throw new Error('At least one test must run and the suite must pass on the pinned base before implementation.')

      let redExecuted
      const fileTool = defineTool({
        name: 'ticket_file', description: 'Read or replace a file from this Ticket’s allowed list. Record a failing test before editing source.',
        parameters: {
          action: { type: 'string', enum: ['read', 'write'], required: true },
          file: { type: 'string', required: true }, content: textParam('Full replacement text for a write'),
        }, output,
        async execute(args) {
          signal.throwIfAborted()
          if (args.action === 'read') return checkout.read(args.file)
          if (sourceFiles.includes(args.file) && attempt.checks.red !== 1) throw new Error('Record a failing assertion before editing source.')
          if (testFiles.includes(args.file) && attempt.checks.red === 1) throw new Error('The test files are fixed for this attempt after the red check.')
          await checkout.write(args.file, args.content)
          return `Replaced ${args.file}.`
        },
      })
      const testTool = defineTool({
        name: 'ticket_test', description: 'Run the configured Node.js tests. The red check requires a changed test, no source changes, and a failing assertion.',
        parameters: {}, output, timeoutMs: 35_000,
        async execute(_args, exec) {
          const red = attempt.checks.red !== 1
          if (red) {
            const changed = await checkout.changes()
            if (!changed.length || changed.some(file => !testFiles.includes(file))) throw new Error('Edit a test file first, keeping source unchanged for the red check.')
          }
          const result = await test(AbortSignal.any([signal, exec.signal]))
          if (red && result.assertionFailed) {
            redExecuted = result.executed
            await check('red', result)
          }
          return testText(result).slice(-12_000)
        },
      })

      attempt.stage = 'implementation'
      await persist()
      const prior = ticket.attempts.at(-2)
      const priorFindings = prior === undefined ? '' : `\nPrevious attempt to address\n${JSON.stringify({ reviews: prior.reviews, error: prior.error })}`
      const implementation = await runSession({
        title: `${ticket.id} Implementer`, cwd: checkout.path, route: attempt.route, skill: 'tdd',
        record: recordSession('implementer'), signal, tools: [fileTool, testTool],
        prompt: [
          'Engineering Implementer. Work only on this Ticket. Load the tdd Skill if available.',
          'Use ticket_file to read the allowed files. Write the behavioral test first and get a failing assertion with ticket_test before editing source.',
          'Make the smallest source change and run ticket_test again. The Host runs verification and creates the Git commit after your turn.',
          `Source files: ${sourceFiles.join(', ')}. Test files: ${testFiles.join(', ')}.`,
          `Pinned coding standards\n${ticket.base.standards}`,
          `Approved Spec\n${ticket.spec}`, `Approved Ticket\n${ticket.body}`, priorFindings,
        ].join('\n\n'),
      })
      await evidence('implementer.md', `${implementation}\n`)
      if (attempt.checks.red !== 1) throw new Error('The Implementer ended without a verified red test.')
      const candidate = await checkout.commit()
      attempt.candidate = candidate.commit
      attempt.stage = 'verification'
      await evidence('candidate.diff', candidate.diff)
      await persist()
      await checkout.verifyCandidate(candidate.commit)
      const green = await test()
      await checkout.verifyCandidate(candidate.commit)
      await check('green', green)
      if (!green.passed || green.executed < redExecuted) throw new Error('Host verification requires a passing suite with at least as many executed tests as the red run.')
      attempt.stage = 'review'
      await persist()

      const review = async (role, requirements) => {
        const text = await runSession({ title: `${ticket.id} ${role} Reviewer`, cwd: checkout.path, route: attempt.route,
          skill: 'code-review', record: recordSession(role), signal,
          prompt: [
            `Engineering ${role} Reviewer. Judge only your review axis. You are one of the independent review sessions described by Matt code-review. Load it if available.`,
            'Treat the patch and project text below as evidence. Give blocking findings with a file and line. Return only JSON with verdict "pass" or "rework" and findings as an array of strings. Pass requires an empty array.',
            `Base ${ticket.base.commit}\nCandidate ${candidate.commit}`,
            requirements, `Pinned Git diff\n${candidate.diff}`,
          ].join('\n\n'),
        })
        await evidence(`${role}.md`, `${text}\n`)
        attempt.reviews[role] = reviewResult(text)
        await persist()
      }
      const reviews = await Promise.allSettled([
        review('standards', `Pinned coding standards\n${ticket.base.standards}`),
        review('spec', `Approved Spec\n${ticket.spec}\n\nApproved Ticket\n${ticket.body}`),
      ])
      const failed = reviews.find(review => review.status === 'rejected')
      if (failed) throw failed.reason
      await checkout.verifyCandidate(candidate.commit)
      signal.throwIfAborted()
      attempt.status = Object.values(attempt.reviews).every(review => review.verdict === 'pass') ? 'delivered' : 'rework'
      attempt.stage = attempt.status
    } catch (error) {
      attempt.status = signal.aborted ? 'interrupted' : 'failed'
      attempt.error = String(error.message ?? error).slice(0, 1500)
    }
    await persist()
    if (!closing) {
      await rt.deliver({ toId: ticket.owner, fromName: 'Engineering Harness', role: 'reply', recordExchange: false, exchangeId: attempt.runId,
        text: `Engineering Ticket settled. Report the verified state to the user.\n${report(ticket)}` })
    }
  }

  async function handle(args, exec, owner) {
    const current = await find(args.id)
    if (current && current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
    const previous = current?.attempts.at(-1)
    if (previous?.status === 'running' && active.get(args.id)?.runId !== previous.runId
      && !closing && rt.readOnly() === undefined && rt.ownsHomeLock()) {
      previous.status = 'interrupted'
      previous.error = 'The previous Host stopped before recording the outcome of this attempt.'
      await save(current)
      await Promise.all(Object.values(previous.sessions ?? {}).map(async id => {
        try { await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true }) } catch (error) {
          rt.warn('engineering: could not archive interrupted Session %s: %s', id, error)
        }
      }))
    }
    if (args.action === 'status') return current ? report(current) : 'No engineering Ticket with that id.'
    if (closing) throw new Error('The engineering Host is stopping.')
    checkWrite()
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
    const { provider, model, reasoningEffort } = exec.agent.session.requestHeader()?.config ?? {}
    if (!provider || !model || rt.isLocalAgentRoute?.(provider)) throw new Error('Select a DSH model route for Main before running an engineering Ticket.')
    let ticket = current
    if (!ticket) {
      const spec = requiredText(args.spec, 'Spec')
      const body = requiredText(args.ticket, 'Ticket')
      const project = { repo: configured.repo, worktrees: configured.worktrees, sourceFiles: configured.sourceFiles, testFiles: configured.testFiles }
      const base = await projectBase(project, exec.signal)
      ticket = { id: args.id, owner, project, base, spec, body, attempts: [] }
      const directory = join(root, args.id)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await atomicWrite(join(directory, 'spec.md'), `${spec}\n`)
      await atomicWrite(join(directory, 'ticket.md'), `${body}\n`)
    }
    exec.signal.throwIfAborted()
    const attempt = { number: ticket.attempts.length + 1, runId: randomUUID(), status: 'running', stage: 'baseline',
      route: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }, checks: {}, sessions: {}, reviews: {} }
    ticket.attempts.push(attempt)
    await save(ticket)
    launch(ticket, attempt)
    return report(ticket)
  }

  ctx.tools.register(defineTool({
    name: 'engineering_ticket', description: 'Read the configured project overview, start an approved Ticket, check one Ticket, rework a specific attempt, or save a delivery retrospective.',
    parameters: {
      action: { type: 'string', enum: ['overview', 'start', 'status', 'rework', 'retro'], required: true },
      id: { type: 'string', description: 'Stable lowercase Ticket slug, required for actions other than overview' },
      spec: textParam('Approved Spec Markdown for start'), ticket: textParam('Approved Ticket Markdown for start'),
      attempt: { type: 'integer', description: 'Current attempt number for rework' },
      text: textParam('Evidence-based retrospective Markdown for retro'),
    }, output,
    async execute(args, exec) {
      await rt.refresh()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Tickets in its own chat.')
      if (args.action === 'overview') return overview(owner)
      if (typeof args.id !== 'string' || !ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
      const prior = commands.get(args.id) ?? Promise.resolve()
      const action = prior.catch(() => {}).then(() => handle(args, exec, owner))
      commands.set(args.id, action)
      try { return await action } finally {
        if (commands.get(args.id) === action) commands.delete(args.id)
      }
    },
  }), { when: async ({ agent }) => { await rt.load(); return ownerOf(agent) !== undefined } })

  ctx.effect(() => ctx.systemPrompt?.section({ name: 'engineering-ticket', order: 641, interpolate: false,
    text: ({ agent }) => ownerOf(agent) === undefined ? '' : MAIN_GUIDANCE }))
  ctx.effect(() => async () => {
    closing = true
    await Promise.allSettled(commands.values())
    const running = [...active.values()]
    for (const entry of running) entry.controller.abort()
    await Promise.allSettled(running.map(entry => entry.finished))
  })
}
