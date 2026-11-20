import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { openCheckout, projectBase, runNodeTests } from './engineering-worktree.js'
import { reviewResult, sessionRunner } from './engineering-sessions.js'
import { output } from './tools.js'

const MAIN_GUIDANCE = [
  'Engineering Tickets run in the configured project. Use the user’s Main chat to discuss the desired behavior, constraints, and the public test seam.',
  'Present a short Spec and a single Ticket with explicit acceptance criteria. Wait for the user to confirm those before using engineering_ticket start.',
  'An accepted run is asynchronous. You can keep talking with the user and use engineering_ticket status. Report a candidate as delivered only when the tool confirms it.',
  'If changes are requested, explain the concrete findings and use rework with the latest attempt number when the user authorizes rework.',
  'After delivery, inspect the reported evidence and use retro to retain a concrete process improvement or follow-up grounded in the run.',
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
  return [`Command: ${JSON.stringify(result.command)}`, `Exit code: ${result.exitCode}`, '', result.stdout, result.stderr].join('\n')
}

export function install(rt) {
  const configured = rt.config.engineering
  if (!configured) return
  const { ctx } = rt
  const root = join(rt.home, 'engineering')
  const runSession = sessionRunner(rt)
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
  }

  async function find(id) {
    try { return JSON.parse(await readFile(join(root, id, 'state.json'), 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  async function save(ticket) {
    checkWrite()
    await atomicWrite(join(root, ticket.id, 'state.json'), `${JSON.stringify(ticket, null, 2)}\n`)
  }

  function report(ticket) {
    const attempt = ticket.attempts.at(-1)
    const status = attempt.status === 'running' && !active.has(ticket.id) ? 'interrupted' : attempt.status
    return JSON.stringify({ id: ticket.id, attempt: attempt.number, status, stage: attempt.stage,
      base: ticket.base.commit, worktree: attempt.worktree, branch: attempt.branch, candidate: attempt.candidate,
      checks: attempt.checks, reviews: attempt.reviews, error: attempt.error,
      evidence: join(root, ticket.id), retro: ticket.retro === true })
  }

  function launch(ticket, attempt) {
    const controller = new AbortController()
    const finished = Promise.resolve().then(() => execute(ticket, attempt, controller.signal)).catch(error => {
      rt.warn('engineering: could not settle %s: %s', ticket.id, error)
    }).finally(() => active.delete(ticket.id))
    active.set(ticket.id, { controller, finished })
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
      if (baseline.exitCode !== 0) throw new Error('Tests must pass on the pinned base before implementation.')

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
          if (red && result.assertionFailed) await check('red', result)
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
      if (green.exitCode !== 0) throw new Error('Host verification of the candidate tests failed.')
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
      await rt.deliver({ toId: ticket.owner, fromName: 'Engineering Harness', role: 'reply', recordExchange: false,
        text: `Engineering Ticket settled. Report the verified state to the user.\n${report(ticket)}` })
    }
  }

  async function handle(args, exec, owner) {
    const current = await find(args.id)
    if (current && current.owner !== owner) throw new Error('This Ticket belongs to another Main Bot.')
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
      if (!current) throw new Error('No engineering Ticket with that id.')
      const previous = current.attempts.at(-1)
      if (active.has(args.id) || args.attempt !== previous.number) return report(current)
      if (previous.status === 'delivered') throw new Error('The Ticket already has a delivered candidate.')
      if (previous.status === 'running') previous.status = 'interrupted'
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
    name: 'engineering_ticket', description: 'Start an approved engineering Ticket, check its status, rework a specific failed attempt, or save its delivery retrospective.',
    parameters: {
      action: { type: 'string', enum: ['start', 'status', 'rework', 'retro'], required: true },
      id: { type: 'string', required: true, description: 'Stable lowercase Ticket slug' },
      spec: textParam('Approved Spec Markdown for start'), ticket: textParam('Approved Ticket Markdown for start'),
      attempt: { type: 'integer', description: 'Current attempt number for rework' },
      text: textParam('Evidence-based retrospective Markdown for retro'),
    }, output,
    async execute(args, exec) {
      await rt.load()
      const owner = ownerOf(exec.agent)
      if (owner === undefined) throw new Error('Only a Main Bot can manage engineering Tickets in its own chat.')
      if (!ticketId.test(args.id)) throw new Error('Use a lowercase Ticket slug of at most 40 characters.')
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
