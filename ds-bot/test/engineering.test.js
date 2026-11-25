import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../src/host/engineering.js'
import { reviewPair, reviewResult, sessionRunner } from '../src/host/engineering-sessions.js'

async function storedTicket(t, status) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-state-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'engineering', 'case')
  const state = join(directory, 'state.json')
  const repo = join(home, 'project')
  const ticket = { id: 'case', owner: 'main', project: { repo }, base: { commit: 'base' }, spec: 'Spec', body: 'Ticket', attempts: [
    { number: 1, runId: 'old-run', status, stage: 'implementation', sessions: { implementer: 'legacy-task' } },
  ] }
  await mkdir(directory, { recursive: true })
  await writeFile(state, JSON.stringify(ticket))
  const archived = []
  function open({ readOnly = false, configured = true } = {}) {
    let tool
    let guard
    const hooks = new Map()
    const ctx = {
      tools: { register(definition) { if (definition.name === 'engineering_ticket') tool = definition }, guard(handler) { guard = handler } },
      on(name, handler) { hooks.set(name, handler) }, effect() {},
      workspaceRegistry: { async archiveSession(id, options) { archived.push({ id, options }) } },
    }
    install({ ctx, config: { engineering: configured ? { repo } : undefined }, home,
      chatOwners: new Map([['chat', 'main']]), isMain: id => id === 'main',
      refresh: async () => {}, readOnly: () => readOnly ? 'Another Host owns this Bot home.' : undefined, ownsHomeLock: () => !readOnly,
      warn: assert.fail })
    return { guard, hooks, call: (action, args) => tool.execute({ action, ...(action === 'overview' ? {} : { id: 'case' }), ...args }, { agent: { id: 'chat' } }) }
  }
  async function put(overrides) {
    const target = join(home, 'engineering', overrides.id)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'state.json'), JSON.stringify({ ...ticket, ...overrides }))
  }
  return { open, archived, home, repo, put, read: async () => JSON.parse(await readFile(state, 'utf8')) }
}

test('project overview reads fresh Ticket summaries for this Main and configured repository', async t => {
  const { open, repo, put, archived, read } = await storedTicket(t, 'running')
  const { call } = open({ readOnly: true })
  await put({ id: 'other-main', owner: 'another-main' })
  await put({ id: 'other-project', project: { repo: join(repo, 'other') } })
  const snapshot = JSON.parse(await call('overview'))
  assert.equal(snapshot.repo, repo)
  assert.equal(snapshot.tracker, join(repo, '.scratch'))
  assert.deepEqual(snapshot.tickets, [{ id: 'case', attempt: 1, status: 'running', stage: 'implementation' }])
  assert.deepEqual(archived, [])
  assert.equal((await read()).attempts[0].status, 'running')
  await put({ id: 'case', attempts: [{ number: 1, status: 'rework', stage: 'review', candidate: 'candidate' }] })
  assert.deepEqual(JSON.parse(await call('overview')).tickets,
    [{ id: 'case', attempt: 1, status: 'rework', stage: 'review', candidate: 'candidate' }])
})

test('the first writable project overview reconciles abandoned standalone and batch work', async t => {
  const { open, archived, home, repo, put, read } = await storedTicket(t, 'running')
  const directory = join(home, 'engineering', '.specs', 'batch')
  const path = join(directory, 'state.json')
  const batch = { id: 'batch', owner: 'main', project: { repo }, status: 'running', stage: 'integration',
    tickets: [{ id: 'member' }], integrated: {}, failures: {} }
  await mkdir(directory, { recursive: true })
  await writeFile(path, JSON.stringify(batch))
  await put({ id: 'member', batch: batch.id, attempts: [
    { number: 1, runId: 'old-member', status: 'running', stage: 'implementation', sessions: { implementer: 'batch-worker' } },
  ] })
  const snapshot = JSON.parse(await open({ readOnly: true }).call('overview'))
  assert.deepEqual(snapshot.tickets.map(ticket => ticket.status), ['running', 'running'])
  assert.equal(snapshot.batches[0].status, 'running')
  assert.deepEqual(archived, [])

  const { call } = open()
  const replies = await Promise.all([call('overview'), call('overview')])
  for (const text of replies) {
    const state = JSON.parse(text)
    assert.deepEqual(state.tickets.map(ticket => [ticket.id, ticket.status]), [['case', 'interrupted'], ['member', 'interrupted']])
    assert.deepEqual(state.batches, [{ id: 'batch', status: 'interrupted', stage: 'integration' }])
  }
  assert.equal((await read()).attempts[0].status, 'interrupted')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).status, 'interrupted')
  assert.deepEqual(archived.map(({ id }) => id).sort(), ['batch-worker', 'legacy-task'])
})

test('rework refuses missing and stale attempt numbers explicitly', async t => {
  const { open, read } = await storedTicket(t, 'rework')
  const { call } = open()
  await assert.rejects(call('rework'), /requires the current attempt number/)
  await assert.rejects(call('rework', { attempt: 2 }), /Attempt 1 is current/)
  assert.equal((await read()).attempts.length, 1)
})

test('only the writable Host reconciles an abandoned run and archives its task sessions', async t => {
  const { open, archived, read } = await storedTicket(t, 'running')
  assert.equal(JSON.parse(await open({ readOnly: true }).call('status')).status, 'running')
  assert.equal((await read()).attempts[0].status, 'running')
  assert.deepEqual(archived, [])
  const report = JSON.parse(await open().call('status'))
  assert.equal(report.status, 'interrupted')
  assert.equal(report.stage, 'implementation')
  assert.equal((await read()).attempts[0].status, 'interrupted')
  assert.deepEqual(archived, [{ id: 'legacy-task', options: { stopActivity: true } }])
})

test('stored engineering task sessions stay closed after a Host restart', async t => {
  const { open } = await storedTicket(t, 'running')
  const { hooks, guard } = open({ configured: false })
  const preStep = hooks.get('agent/pre-step')
  const next = async () => ({ kind: 'enter', messages: [] })
  for (const id of ['legacy-task', 'session-engineering-9a4cd2e2-c0e4-46db-9337-19a9e9230479']) {
    const agent = { id }
    assert.deepEqual(await preStep({ agent }, next), { kind: 'reject' })
    assert.match(guard({ agent, name: 'skill' }), /unavailable/)
  }
  assert.equal((await preStep({ agent: { id: 'chat' } }, next)).kind, 'enter')
  assert.equal(guard({ agent: { id: 'chat' }, name: 'skill' }), undefined)
})

test('engineering tools mount for Main Bot without static config and stay scoped to Main own chat', async () => {
  const registrations = new Map()
  let section
  const ctx = {
    tools: {
      register(definition, options) { registrations.set(definition.name, { definition, options }); return () => {} },
      guard() {},
    },
    on() {},
    systemPrompt: { section(options) { section = options } },
    effect(installEffect) { installEffect() },
  }
  const runtime = {
    ctx, config: {}, home: '/unused', load: async () => {}, refresh: async () => {},
    chatOwners: new Map([['current-main', 'main'], ['worker', 'worker']]),
    isMain: id => id === 'main',
  }
  install(runtime)
  assert.ok(registrations.has('engineering_project'))
  assert.ok(registrations.has('engineering_ticket'))
  assert.ok(registrations.has('engineering_spec'))
  const { definition, options } = registrations.get('engineering_ticket')
  assert.equal(await options.when({ agent: { id: 'current-main' } }), true)
  assert.equal(await options.when({ agent: { id: 'worker' } }), false)
  assert.equal(await options.when({ agent: { id: 'main-in-a-group' } }), false)
  await assert.rejects(definition.execute({ action: 'status', id: 'case' }, { agent: { id: 'worker' } }), /Main Bot/)
  await assert.rejects(definition.execute({ action: 'overview' }, { agent: { id: 'worker' } }), /Main Bot/)
  await assert.rejects(definition.execute({ action: 'status' }, { agent: { id: 'current-main' } }), /Ticket slug/)
  assert.equal(section.text({ agent: { id: 'worker' } }), '')
  const guidance = section.text({ agent: { id: 'current-main' } })
  assert.match(guidance, /engineering_ticket overview/)
  assert.match(guidance, /scope correction/)
  assert.match(guidance, /When a milestone settles/)
})

test('multi-project registry persists across restarts and follows Main working folder switches', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-projects-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const makeRepo = async name => {
    const dir = join(home, name)
    await mkdir(dir)
    await writeFile(join(dir, 'README.md'), `# ${name}\n`)
    execFileSync('git', ['-C', dir, 'init', '-q'])
    execFileSync('git', ['-C', dir, 'add', '.'])
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
    return realpath(dir)
  }
  const repoA = await makeRepo('repo-a')
  const repoB = await makeRepo('repo-b')
  let mainWorkDir
  let canMove = true
  const mount = () => {
    const tools = new Map()
    const ctx = { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {} }
    install({
      ctx, config: {}, home,
      chatOwners: new Map([['main-chat', 'main']]), isMain: id => id === 'main',
      workDirOf: () => mainWorkDir,
      botOf: () => ({ name: 'Main', workDir: mainWorkDir }),
      cleanWorkDir: realpath,
      sessionsOfBot: () => ['main-chat'],
      approveFolder: async () => { if (!canMove) throw new Error('Working folder access denied.') },
      updateBot: async (_owner, { workDir }) => { mainWorkDir = workDir },
      load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
    })
    return (name, args) => tools.get(name).execute(args, { agent: { id: 'main-chat' }, signal: new AbortController().signal })
  }

  let call = mount()
  const emptyOverview = JSON.parse(await call('engineering_ticket', { action: 'overview' }))
  assert.equal(emptyOverview.repo, null)
  assert.equal(emptyOverview.needsProject, true)

  const regA = JSON.parse(await call('engineering_project', { action: 'register', repo: repoA }))
  assert.equal(regA.activeRepo, repoA)
  assert.ok(!regA.project.worktrees.startsWith(repoA))

  const regB = JSON.parse(await call('engineering_project', { action: 'register', repo: repoB, select: false }))
  assert.equal(regB.activeRepo, repoA)
  assert.equal(regB.projects.length, 2)

  // Persists across restart
  call = mount()
  const listed = JSON.parse(await call('engineering_project', { action: 'list' }))
  assert.equal(listed.activeRepo, repoA)
  assert.equal(listed.projects.length, 2)

  // Main working folder switch selects repoB automatically
  mainWorkDir = repoB
  const overviewB = JSON.parse(await call('engineering_ticket', { action: 'overview' }))
  assert.equal(overviewB.repo, repoB)

  canMove = false
  await assert.rejects(call('engineering_project', { action: 'select', repo: repoA }), /access denied/)
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'overview' })).repo, repoB)
  canMove = true
  await call('engineering_project', { action: 'select', repo: repoA })
  assert.equal(JSON.parse(await call('engineering_ticket', { action: 'overview' })).repo, repoA)
  assert.equal(mainWorkDir, repoA)

  const removed = JSON.parse(await call('engineering_project', { action: 'remove', repo: repoB }))
  assert.equal(removed.projects.length, 1)
  assert.equal(removed.projects[0].repo, repoA)
})

test('delivered standalone Ticket merges via --no-ff only after explicit confirmation and cleans up its worktree', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-merge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repoRaw = join(home, 'repo')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'app.mjs'), 'export const v = 1\n')
  execFileSync('git', ['-C', repoRaw, 'init', '-q'])
  execFileSync('git', ['-C', repoRaw, 'add', '.'])
  execFileSync('git', ['-C', repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  const repo = await realpath(repoRaw)
  const targetBranch = execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

  const tools = new Map()
  const runtime = {
    ctx: { tools: { register(d) { tools.set(d.name, d) }, guard() {} }, on() {}, effect() {}, workspaceRegistry: { async archiveSession() {} } },
    config: {}, home, chatOwners: new Map([['main-chat', 'main'], ['worker', 'worker']]),
    isMain: id => id === 'main',
    botOf: () => ({ name: 'Main' }), cleanWorkDir: realpath, sessionsOfBot: () => ['main-chat'], approveFolder: async () => {},
    updateBot: async () => {},
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true, warn() {},
  }
  install(runtime)

  const call = (name, args, id = 'main-chat') => tools.get(name).execute(args, { agent: { id }, signal: new AbortController().signal })
  await call('engineering_project', { action: 'register', repo })
  const worktrees = JSON.parse(await call('engineering_project', { action: 'list' })).projects[0].worktrees
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const checkout = await (await import('../src/host/engineering-worktree.js')).openCheckout(
    { repo, worktrees }, { repo, commit: baseCommit, standards: '', standardsFiles: [] }, 'feat-1-run-1',
  )
  await checkout.write('docs/notes.md', '# Feature\n')
  const { commit } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'feat-1')
  await mkdir(ticketDir, { recursive: true })
  await writeFile(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'feat-1', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit, branch: targetBranch },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'run-1', status: 'delivered', stage: 'delivered', worktree: checkout.path, branch: checkout.branch, candidate: commit, reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } } }],
  }))

  await assert.rejects(call('engineering_ticket', { action: 'merge', id: 'feat-1' }), /explicit confirmation/i)
  await assert.rejects(call('engineering_ticket', { action: 'merge', id: 'feat-1', confirm: true }, 'worker'), /Main Bot/)
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)

  execFileSync('git', ['-C', repo, 'switch', '-qc', 'maintenance'])
  await assert.rejects(call('engineering_ticket', { action: 'merge', id: 'feat-1', confirm: true }), /expected/)
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)
  execFileSync('git', ['-C', repo, 'switch', '-q', targetBranch])

  const merged = JSON.parse(await call('engineering_ticket', { action: 'merge', id: 'feat-1', confirm: true }))
  assert.equal(merged.merge.branch, targetBranch)
  assert.equal(merged.merge.merged, commit)
  assert.equal(execFileSync('git', ['-C', repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit], { encoding: 'utf8' }).trim(), `${baseCommit} ${commit}`)
  assert.equal(await readFile(join(repo, 'docs/notes.md'), 'utf8'), '# Feature\n')
  assert.doesNotMatch(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }), /feat-1-run-1/)

  // Idempotent on repeat merge
  const again = JSON.parse(await call('engineering_ticket', { action: 'merge', id: 'feat-1', confirm: true, targetBranch }))
  assert.equal(again.merge.mergeCommit, merged.merge.mergeCommit)

  // Non-delivered ticket rejected
  await writeFile(join(home, 'engineering', 'not-ready', 'state.json'), JSON.stringify({
    id: 'not-ready', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit },
    attempts: [{ number: 1, status: 'rework', stage: 'review' }],
  })).catch(async () => {
    await mkdir(join(home, 'engineering', 'not-ready'), { recursive: true })
    await writeFile(join(home, 'engineering', 'not-ready', 'state.json'), JSON.stringify({
      id: 'not-ready', owner: 'main', project: { repo, worktrees }, base: { repo, commit: baseCommit },
      attempts: [{ number: 1, status: 'rework', stage: 'review' }],
    }))
  })
  await assert.rejects(call('engineering_ticket', { action: 'merge', id: 'not-ready', confirm: true }), /delivered/i)
})

test('each review must give a structured, unambiguous verdict', () => {
  assert.deepEqual(reviewResult('{"verdict":"pass","findings":[]}'), { verdict: 'pass', findings: [] })
  assert.deepEqual(reviewResult('{"verdict":"rework","findings":["index.js:7 uses let without reassignment"]}'), {
    verdict: 'rework', findings: ['index.js:7 uses let without reassignment'],
  })
  assert.throws(() => reviewResult('It looks good.'), /valid review/)
  assert.throws(() => reviewResult('{"verdict":"pass","findings":["Blocking violation"]}'), /valid review/)
  assert.throws(() => reviewResult('{"verdict":"rework","findings":[]}'), /valid review/)
})

test('a task that cannot be archived cancels the turn and keeps its tool guard closed', async () => {
  let guard
  let cancelled
  let recorded
  const ctx = {
    on() { return () => {} },
    tools: { get() {}, guard() {} },
    sessionController: {
      async create({ sessionId }) {
        assert.match(sessionId, /^session-engineering-/)
        assert.equal(sessionId, recorded)
        return { sessionId }
      },
      async prompt() {},
      async wait() { return { reason: 'timeout' } },
      async cancel({ sessionId }) { cancelled = sessionId },
    },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() { throw new Error('archive failed') } },
  }
  const agent = {
    session: { header: { cwd: '/ticket' } },
    ctx: { tools: {
      restrict() { return () => {} },
      guard(handler) { guard = handler; return () => { guard = undefined } },
      register() { return () => {} },
    } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })
  await assert.rejects(run({ title: 'Case', cwd: '/ticket', route: {}, prompt: 'Perform the case',
    tools: [{ name: 'ticket_file' }], record: async id => { recorded = id }, signal: new AbortController().signal }), /archive failed/)
  assert.equal(cancelled, recorded)
  assert.match(guard?.({ name: 'ticket_file' }) ?? '', /unavailable/)
  assert.match(guard?.({ name: 'bash' }) ?? '', /unavailable/)
})

test('implement and review sessions apply role sandboxes, approval never, tool guards, and trace verification', async () => {
  const registeredTools = new Set(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'skill', 'subagent', 'message_bot'])
  const listeners = new Map()
  const presetCalls = []
  const approvalCalls = []
  const restrictions = []
  let guard
  const liveChecks = []
  let activeRole = 'implement'
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'permissionPresets') return { set(session, mode) { presetCalls.push({ session, mode }) } }
      if (name === 'approval') return { setPolicy(agent, policy) { approvalCalls.push({ agent, policy }) } }
    },
    tools: {
      get(name) { return registeredTools.has(name) ? { name } : undefined },
      guard() {},
    },
    sessionController: {
      async create({ sessionId }) { return { sessionId } },
      async prompt({ sessionId }) {
        if (activeRole === 'implement') {
          liveChecks.push({
            implSkill: guard({ name: 'skill', arguments: { name: 'implement' } }),
            subagent: guard({ name: 'subagent' }),
          })
        } else {
          liveChecks.push({
            bash: guard({ name: 'bash' }),
            wrongSkill: guard({ name: 'skill', arguments: { name: 'tdd' } }),
            reviewSkill: guard({ name: 'skill', arguments: { name: 'code-review' } }),
          })
        }
        const emit = listeners.get('session/event')
        emit?.({ id: sessionId }, { type: 'tool/call', data: { callId: 'c1', name: 'skill', arguments: '{"name":"tdd"}' } })
        emit?.({ id: sessionId }, { type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: 'loaded' } } })
        emit?.({ id: sessionId }, { type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"command":"npm test"}' } })
        emit?.({ id: sessionId }, { type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: '2 passed\n[exit code: 0]', isError: false } } })
        emit?.({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
      async wait() {
        return { reason: 'idle', output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: 'Done' }] } } } }] } }
      },
    },
    sessions: { async flush() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { async archiveSession() {} },
  }
  const agent = {
    session: { id: 'sess', header: { cwd: '/ticket' } },
    ctx: { tools: {
      restrict(options) { restrictions.push(options); return () => {} },
      guard(handler) { guard = handler; return () => {} },
      register() { return () => {} },
    } },
  }
  const run = sessionRunner({ ctx, resolveAgent: async () => agent, selectSessionModel: async () => {} })

  const impl = await run({ title: 'Impl', cwd: '/ticket', route: {}, role: 'implement', prompt: 'Go',
    record: async () => {}, signal: new AbortController().signal })
  assert.equal(presetCalls.at(-1).mode, 'workspace-write')
  assert.equal(approvalCalls.at(-1).policy, 'never')
  assert.ok(restrictions.at(-1).allow.includes('bash') && restrictions.at(-1).allow.includes('write'))
  assert.ok(!restrictions.at(-1).allow.includes('subagent') && !restrictions.at(-1).allow.includes('message_bot'))
  assert.equal(liveChecks[0].implSkill, undefined)
  assert.match(liveChecks[0].subagent ?? '', /unavailable/)
  assert.equal(impl.text, 'Done')
  assert.deepEqual(impl.skills, ['tdd'])
  assert.equal(impl.commands.length, 1)
  assert.match(impl.verification, /npm test/)
  assert.match(impl.verification, /2 passed/)

  activeRole = 'review'
  await run({ title: 'Rev', cwd: '/ticket', route: {}, role: 'review', skill: 'code-review', prompt: 'Review',
    record: async () => {}, signal: new AbortController().signal })
  assert.equal(presetCalls.at(-1).mode, 'read-only')
  assert.equal(approvalCalls.at(-1).policy, 'never')
  assert.deepEqual(restrictions.at(-1).allow.slice().sort(), ['glob', 'grep', 'read', 'skill'])
  assert.equal(liveChecks[1].reviewSkill, undefined)
  assert.match(liveChecks[1].bash ?? '', /unavailable/)
  assert.match(liveChecks[1].wrongSkill ?? '', /Only the code-review Skill/)
})

test('reviewPair includes baseline code smells even without repo standards and passes verification evidence', async () => {
  const calls = []
  const stored = {}
  await reviewPair(async options => {
    calls.push(options)
    return '{"verdict":"pass","findings":[]}'
  }, {
    title: 'doc-ticket', cwd: '/worktree', route: { provider: 'p', model: 'm' }, signal: new AbortController().signal,
    base: { commit: 'base123', standards: '', standardsFiles: [] }, commit: 'cand456',
    diff: 'diff --git a/docs/a.md b/docs/a.md', verification: '$ npm test\nok',
    scope: 'Approved Spec', record: async () => {}, store: async (role, text) => { stored[role] = text },
  })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.role === 'review' && call.cwd === '/worktree'))
  const standardsCall = calls.find(call => call.title.includes('standards'))
  const specCall = calls.find(call => call.title.includes('spec'))
  assert.match(standardsCall.prompt, /Mysterious Name/)
  assert.match(standardsCall.prompt, /No repository standards file/)
  assert.match(standardsCall.prompt, /\$ npm test/)
  assert.match(specCall.prompt, /Approved Spec/)
  assert.match(specCall.prompt, /\$ npm test/)
})
