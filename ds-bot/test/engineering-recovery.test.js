import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { install } from '../src/host/engineering.js'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
const TOOL_NAMES = new Set(['read', 'write', 'edit', 'str_replace_editor', 'apply_patch', 'glob', 'grep', 'bash',
  'job_output', 'job_kill', 'job_list', 'todo_write', 'skill'])

const pass = '{"verdict":"pass","findings":[]}'

async function harness(t, behavior, { roster = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-engineering-recovery-'))
  const repoRaw = join(home, 'project')
  await mkdir(repoRaw)
  await writeFile(join(repoRaw, 'index.mjs'), 'export const value = 1\n')
  await writeFile(join(repoRaw, 'CODING_STANDARDS.md'), 'Use const for fixed values.\n')
  git(repoRaw, 'init', '-q')
  git(repoRaw, 'add', '.')
  git(repoRaw, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Initial fixture')
  const repo = await realpath(repoRaw)
  const targetBranch = git(repo, 'symbolic-ref', '--short', 'HEAD')
  const base = git(repo, 'rev-parse', 'HEAD')
  const worktrees = join(home, 'worktrees')

  const tools = new Map()
  const listeners = new Map()
  const sessions = new Map()
  const prompts = new Map()
  const answers = new Map()
  const archived = []
  const deliveries = []
  const warnings = []
  const disposers = []
  const restrictions = []

  const emit = (name, ...payload) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...payload)
  }
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
      get(name) {
        return TOOL_NAMES.has(name) ? { name } : undefined
      },
    },
    on(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
      return () => {
        const at = list.indexOf(handler)
        if (at >= 0) list.splice(at, 1)
      }
    },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    systemPrompt: { section: () => () => {} },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: ({ session }) => ({ mode: session.mode ?? 'workspace-write' }) }
      if (name === 'approval') return { overrideOf: session => session.approval, config: { policy: 'ask' } }
      return undefined
    },
    sessionController: {
      async create({ cwd, sessionId }) {
        const session = {
          id: sessionId, header: { cwd }, title: '', mode: undefined, approval: undefined, restricted: undefined,
          append(type, data) {
            if (type === 'sandbox/mode') session.mode = data.mode
            if (type === 'approval/policy') session.approval = data.policy
          },
        }
        const local = new Map()
        const agent = {
          id: sessionId, session, status: 'idle', local,
          ctx: {
            tools: {
              restrict(options) {
                session.restricted = options
                restrictions.push({ sessionId, options })
                return () => {}
              },
              guard() { return () => {} },
              register(tool) {
                local.set(tool.name, tool)
                return () => local.delete(tool.name)
              },
            },
          },
        }
        sessions.set(sessionId, agent)
        return { sessionId }
      },
      async prompt({ sessionId, content }) {
        const agent = sessions.get(sessionId)
        const prompt = (content ?? []).map(block => block.text ?? '').join('\n')
        prompts.set(sessionId, prompt)
        const result = await behavior({ title: agent.session.title, cwd: agent.session.header.cwd, sessionId, prompt, tools: agent.local })
        const text = typeof result === 'string' ? result : result?.text ?? ''
        for (const [index, entry] of (result?.commandResults ?? []).entries()) {
          const callId = `bash-${index}`
          emit('session/event', { id: sessionId }, {
            type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command: entry.command }) },
          })
          emit('session/event', { id: sessionId }, {
            type: 'tool/result',
            data: { callId, message: { toolCallId: callId, content: entry.output, ...(entry.isError ? { isError: true } : {}) } },
          })
        }
        for (const [index, name] of (result?.skills ?? []).entries()) {
          const callId = `skill-${index}`
          emit('session/event', { id: sessionId }, {
            type: 'tool/call', data: { callId, name: 'skill', arguments: JSON.stringify({ name }) },
          })
          emit('session/event', { id: sessionId }, {
            type: 'tool/result', data: { callId, message: { toolCallId: callId, content: 'loaded' } },
          })
        }
        emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
        answers.set(sessionId, text)
      },
      async wait({ sessionId }) {
        return {
          reason: 'idle',
          output: { records: [{ event: { data: { message: { content: [{ type: 'text', text: answers.get(sessionId) ?? '' }] } } } }] },
        }
      },
      async cancel() {},
    },
    sessionTitle: { async rename(session, title) { session.title = title } },
    sessions: { async flush() {} },
    workspaceRegistry: {
      async unarchiveSession(id) { assert.ok(archived.includes(id)) },
      async archiveSession(id) {
        archived.push(id)
      },
    },
  }

  const runtime = {
    ctx, config: { engineering: { repo, worktrees } }, home,
    chatOwners: new Map([['main-chat', 'main'], ['worker-chat', 'worker']]),
    isMain: id => id === 'main',
    load: async () => {}, refresh: async () => {},
    readOnly: () => undefined, ownsHomeLock: () => true,
    warn: (...args) => warnings.push(args),
    deliver: async message => { deliveries.push(message) },
    resolveAgent: async sessionId => sessions.get(sessionId),
    selectSessionModel: async () => {},
    workDirOf: () => repo,
    botOf: () => ({ name: 'Main', workDir: repo }),
    cleanWorkDir: async path => path,
    sessionsOfBot: () => ['main-chat'],
    approveFolder: async () => {},
    updateBot: async () => {},
  }
  if (roster) {
    const bots = { main: { id: 'main', name: 'Chief', model: 'mock/mock-model', workDir: repo } }
    Object.assign(runtime, {
      state: { bots, mainBotIds: ['main'] },
      botOf: id => bots[id],
      findBot: name => Object.values(bots).find(bot => bot.name === name),
      saveSection: async ({ name }) => ({ id: 'section', name }),
      createBot: async bot => (bots[bot.name] = { ...bot, id: bot.name }),
      createSession: async (title, { dir }) => (await ctx.sessionController.create({ sessionId: 's-' + sessions.size, cwd: dir })).sessionId,
      desiredModel: async bot => bot.model,
      taskOwners: new Map(),
      taskOf: id => runtime.taskOwners.get(id),
      save: async () => {},
    })
  }
  install(runtime)

  const mainAgent = { id: 'main-chat', session: { requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' } }) } }
  const workerAgent = { id: 'worker-chat', session: mainAgent.session }
  const call = (args, agent = mainAgent) => tools.get('engineering_ticket').execute(args, { agent, signal: new AbortController().signal })
  const spec = async args => JSON.parse(await tools.get('engineering_spec').execute(args, { agent: mainAgent, signal: new AbortController().signal }))
  const state = async id => JSON.parse(await readFile(join(home, 'engineering', id, 'state.json'), 'utf8'))
  async function settle(id, number) {
    const end = Date.now() + 15_000
    while (Date.now() < end) {
      const attempt = (await state(id).catch(() => undefined))?.attempts?.[number - 1]
      if (attempt && attempt.status !== 'running') return attempt
      await delay(20)
    }
    throw new Error(`Attempt ${number} of ${id} did not settle`)
  }
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
    await rm(home, { recursive: true, force: true })
  })
  const restart = async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose()
    listeners.clear()
    install(runtime)
    await runtime.engineering.recover()
  }
  return { home, repo, targetBranch, base, restart, sessions, prompts, archived, deliveries, warnings, call, spec, state, settle, workerAgent, runtime }
}

test('resume continues a failed attempt in its retained worktree and keeps its evidence', async t => {
  const implementations = { count: 0 }
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'recover-ticket Implementer') {
      implementations.count += 1
      if (implementations.count === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The Implementer stopped before committing.')
      }
      await writeFile(join(cwd, 'finished.mjs'), 'export const finished = true\n')
      return { text: 'Finished the Ticket.', skills: ['tdd'],
        commandResults: [{ command: 'node --test', output: 'ok 1\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })

  await testHarness.call({ action: 'start', id: 'recover-ticket', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const first = await testHarness.settle('recover-ticket', 1)
  assert.equal(first.status, 'failed')
  assert.match(first.error, /stopped before committing/)
  assert.ok(first.worktree)
  assert.ok(first.branch)

  await assert.rejects(testHarness.call({ action: 'resume', id: 'recover-ticket', attempt: 1 }), /explicit confirmation/)
  assert.equal((await testHarness.state('recover-ticket')).attempts.length, 1)
  const receipt = JSON.parse(await testHarness.call({ action: 'resume', id: 'recover-ticket', attempt: 1, confirm: true }))
  assert.equal(receipt.attempt, 2)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.continuation.sourceAttempt, 1)
  assert.equal(receipt.continuation.sourceStatus, 'failed')
  assert.equal(receipt.worktree, first.worktree)

  const second = await testHarness.settle('recover-ticket', 2)
  assert.equal(second.status, 'delivered', second.error)
  assert.equal(second.worktree, first.worktree)
  assert.equal(second.branch, first.branch)
  assert.equal(second.continuation.sourceAttempt, 1)
  assert.deepEqual(second.continuation.retainedFiles, ['retained.mjs'])
  assert.equal(second.continuation.evidence['verification.md'], true)
  assert.match(second.verification, /node --test \[status: ok\]/)
  assert.deepEqual(Object.keys(second.reviews).sort(), ['spec', 'standards'])
  assert.equal(second.reviews.standards.verdict, 'pass')
  assert.equal(second.reviews.spec.verdict, 'pass')
  assert.ok(second.sessions.standards && second.sessions.spec)
  assert.match(git(testHarness.repo, 'show', `${second.candidate}:retained.mjs`), /retained = true/)
  assert.match(git(testHarness.repo, 'show', `${second.candidate}:finished.mjs`), /finished = true/)
  assert.equal(git(testHarness.repo, 'rev-parse', first.branch), second.candidate)

  const state = await testHarness.state('recover-ticket')
  assert.equal(state.attempts.length, 2)
  assert.equal(state.attempts[0].status, 'failed')
  assert.equal(state.attempts[0].candidate, undefined)
  assert.match(await readFile(join(testHarness.home, 'engineering', 'recover-ticket', 'attempt-1', 'implementer.md'), 'utf8'),
    /did not return a final answer/)
  assert.match(await readFile(join(testHarness.home, 'engineering', 'recover-ticket', 'attempt-2', 'verification.md'), 'utf8'),
    /node --test/)

  const implementer = testHarness.sessions.get(second.sessions.implementer)
  assert.equal(implementer.session.mode, 'workspace-write')
  assert.equal(implementer.session.approval, 'never')
  assert.ok(implementer.session.restricted.allow.includes('bash'))
  assert.ok(!implementer.session.restricted.allow.includes('subagent'))

  const receiptAfter = JSON.parse(await testHarness.call({ action: 'status', id: 'recover-ticket' }))
  assert.equal(receiptAfter.candidate, second.candidate)
  assert.equal(receiptAfter.attempt, 2)
  assert.equal(receiptAfter.history[0].evidence, join(testHarness.home, 'engineering', 'recover-ticket', 'attempt-1'))
})

test('the receipt distinguishes a reported pipeline red from the shell status and keeps per-attempt Skill calls', async t => {
  const host = await harness(t, async ({ cwd }) => {
    await writeFile(join(cwd, 'checked.mjs'), 'export const checked = true\n')
    return {
      text: 'Red then green', skills: ['tdd'],
      commandResults: [
        { command: 'node --test | tail -30; echo "EXIT:${PIPESTATUS[0]}"', output: 'fail 1\nEXIT:1\n[exit code: 0]' },
        { command: 'node --test', output: 'diagnostic: EXIT:9\n[exit code: 0]' },
      ],
    }
  }, { roster: true })
  await host.call({ action: 'start', id: 'shell-check', spec: 'Approved', ticket: 'Test', review: false })
  const result = await host.settle('shell-check', 1)
  const receipt = JSON.parse(await host.call({ action: 'status', id: 'shell-check' }))
  assert.equal(receipt.status, 'delivered')
  assert.equal(receipt.checks.failedCommands, 0)
  assert.equal(receipt.checks.reportedPipelineFailures, 1)
  assert.match(receipt.verification, /shell: ok, first pipeline command reported exit 1/)
  assert.deepEqual(receipt.history[0].skills, result.skills)
  assert.equal(receipt.history[0].skills[0].name, 'tdd')
  const log = JSON.parse(await readFile(join(receipt.attemptEvidence, 'verification.json'), 'utf8'))
  assert.equal(log.commands[0].exitCode, 0)
  assert.equal(log.commands[0].reportedPipelineExit, 1)
  assert.equal(log.commands[1].reportedPipelineExit, undefined)
  assert.match(host.prompts.get(result.sessions.implementer), /preserve the exit status/)
})

test('a Merger and a batch review continue interrupted conversations only on the same integration commit', async t => {
  const calls = []
  const host = await harness(t, async ({ title, cwd, sessionId }) => {
    calls.push({ title, sessionId })
    if (title === 'module Implementer') await writeFile(join(cwd, 'item.mjs'), 'export const item = 1\n')
    if (/Merger|spec Reviewer/.test(title) && calls.filter(call => call.title === title).length === 1) throw new Error('connection lost')
    if (title.endsWith('Reviewer')) return pass
    return { text: 'Passed', commandResults: [{ command: 'npm test', output: 'ok\n[exit code: 0]' }] }
  }, { roster: true })
  const id = 'integration-retry'
  async function run(action) {
    await host.spec({ action, id, spec: 'Approved', tickets: [{ id: 'module', ticket: 'Build module' }] })
    for (let i = 0; i < 200; i++) {
      const result = await host.spec({ action: 'status', id })
      if (result.status !== 'running') return result
      await delay(50)
    }
    assert.fail('The batch did not settle')
  }
  const interrupted = await run('start')
  assert.equal(interrupted.status, 'blocked')
  const reviewing = await run('resume')
  assert.equal(reviewing.status, 'blocked')
  assert.equal(reviewing.integration.session, interrupted.integration.session)
  assert.equal(reviewing.reviews.standards.verdict, 'pass')
  const complete = await run('resume')
  assert.equal(complete.status, 'delivered', complete.error)
  assert.equal(complete.commit, interrupted.integration.commit)
  assert.equal(complete.sessions.spec, reviewing.sessions.spec)
  assert.equal(complete.sessions.standards, reviewing.sessions.standards)
  assert.equal(calls.filter(call => call.title.endsWith('Merger')).length, 2)
  assert.equal(calls.filter(call => call.title.endsWith('standards Reviewer')).length, 1)
})

// Older Hosts saved the platform alias in project.repo, while the approved Git
// base and the project registry already held the physical path.
async function restartFromAlias(host, target, ...directories) {
  const alias = join(host.home, 'project-alias')
  await symlink(target, alias, 'junction')
  for (const key of directories) {
    const file = join(host.home, 'engineering', key, 'state.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    saved.project.repo = alias
    await writeFile(file, JSON.stringify(saved))
  }
  await host.restart()
}

test('Chief resumes a failed batch member in the same Bot Session without redoing integrated work', async t => {
  let first = true
  const host = await harness(t, async ({ title, cwd }) => {
    if (title === 'member Implementer' && first) {
      first = false
      await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
      throw new Error('connection lost')
    }
    if (title === 'member Implementer') assert.match(await readFile(join(cwd, 'retained.mjs'), 'utf8'), /true/)
    if (title === 'setup Implementer') await writeFile(join(cwd, 'setup.mjs'), 'export const ready = true\n')
    return { text: 'Checked', commandResults: [{ command: 'npm test', output: 'ok\n[exit code: 0]' }] }
  }, { roster: true })
  const batch = 'two-tickets'
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const result = await host.spec({ action: 'status', id: batch })
      if (result.status !== 'running') return result
      await delay(50)
    }
    assert.fail('The batch did not settle')
  }
  await host.spec({ action: 'start', id: batch, spec: 'Approved', review: false, tickets: [
    { id: 'setup', ticket: 'Prepare' }, { id: 'member', ticket: 'Finish', blockedBy: ['setup'] },
  ] })
  const failed = await settled()
  assert.equal(failed.status, 'blocked')
  const prior = await host.settle('member', 1)
  assert.equal(prior.status, 'failed')
  await restartFromAlias(host, host.repo, join('.specs', batch), 'member', 'setup')
  const request = { action: 'resume', id: batch, ticketId: 'member', attempt: 1 }
  await assert.rejects(host.spec(request), /confirmation/)
  await host.spec({ ...request, confirm: true })
  const done = await settled()
  assert.equal(done.status, 'delivered', done.error)
  assert.equal(done.repo, host.repo)
  const next = await host.settle('member', 2)
  assert.equal(next.sessions.implementer, prior.sessions.implementer)
  assert.equal(next.worktree, prior.worktree)
  assert.equal(done.tickets[0].commit, failed.tickets[0].commit)
  assert.equal((await host.state('setup')).attempts.length, 1)
})

test('an interrupted review resumes only the missing axis on its original candidate and Session', async t => {
  const calls = []
  const host = await harness(t, async ({ title, cwd }) => {
    calls.push(title)
    if (title.endsWith('Implementer')) {
      await writeFile(join(cwd, 'result.mjs'), 'export const checked = true\n')
      return { text: 'Candidate ready', commandResults: [{ command: 'npm test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('spec Reviewer') && calls.filter(value => value === title).length === 1) throw new Error('connection lost')
    return pass
  }, { roster: true })
  await host.call({ action: 'start', id: 'axis-retry', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const first = await host.settle('axis-retry', 1)
  assert.equal(first.status, 'failed')
  assert.equal(first.reviews.standards.verdict, 'pass')
  assert.match(first.error, /connection lost/)
  const resume = { action: 'resume', id: 'axis-retry', attempt: 1, confirm: true }
  const file = join(first.worktree, 'result.mjs')
  const original = await readFile(file)
  await writeFile(file, 'modified after the first verdict')
  await assert.rejects(host.call(resume), /clean candidate/)
  await writeFile(file, original)
  const reviewing = host.runtime.taskOf(first.sessions.spec)
  reviewing.botId = first.bots.standards
  await assert.rejects(host.call(resume), /no longer belongs/)
  reviewing.botId = first.bots.spec
  host.runtime.live = new Map([[first.sessions.spec, { turn: {} }]])
  await assert.rejects(host.call(resume), /busy/)
  host.runtime.live.clear()
  assert.equal((await host.state('axis-retry')).attempts.length, 1)
  await restartFromAlias(host, host.repo, 'axis-retry')
  await host.call(resume)
  const next = await host.settle('axis-retry', 2)
  assert.equal(next.status, 'delivered', next.error)
  assert.deepEqual(calls.slice(3), ['axis-retry spec Reviewer'])
  assert.equal(next.candidate, first.candidate)
  assert.equal(next.sessions.spec, first.sessions.spec)
  assert.equal(next.sessions.standards, first.sessions.standards)
  assert.equal(next.reviews.spec.verdict, 'pass')
  assert.equal(next.reviews.standards.verdict, 'pass')
  assert.equal(next.continuation.reviewCommit, first.candidate)
  const receipt = JSON.parse(await host.call({ action: 'status', id: 'axis-retry' }))
  assert.equal(receipt.repo, host.repo)
  assert.equal(receipt.verificationFrom, 1)
  assert.equal(receipt.history[1].verificationFrom, 1)
  assert.equal(host.sessions.get(next.sessions.spec).session.mode, 'read-only')
  assert.equal((await host.state('axis-retry')).attempts[0].reviews.spec, undefined)
})

test('a resumed candidate is reviewed by two fresh read-only Sessions on the same pinned evidence', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'review-resume Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The Implementer stopped before committing.')
      }
      await writeFile(join(cwd, 'finished.mjs'), 'export const finished = true\n')
      return { text: 'Finished the Ticket.', commandResults: [{ command: 'node --test', output: 'ok 1\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  }, { roster: true })

  await testHarness.call({ action: 'start', id: 'review-resume', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const first = await testHarness.settle('review-resume', 1)
  assert.equal(first.status, 'failed')
  await testHarness.call({ action: 'resume', id: 'review-resume', attempt: 1, confirm: true })
  const second = await testHarness.settle('review-resume', 2)
  assert.equal(second.status, 'delivered', second.error)

  assert.equal(second.sessions.implementer, first.sessions.implementer)
  assert.equal(second.bots.implementer, first.bots.implementer)
  assert.equal(testHarness.runtime.botOf(first.bots.implementer).tasks.length, 1)
  const ids = second.sessions
  assert.equal(new Set([ids.implementer, ids.standards, ids.spec]).size, 3)
  assert.ok(![ids.implementer, ids.standards, ids.spec].includes('main-chat'))
  for (const role of ['standards', 'spec']) {
    const reviewer = testHarness.sessions.get(ids[role])
    assert.equal(reviewer.session.mode, 'read-only')
    assert.equal(reviewer.session.approval, 'never')
    assert.deepEqual(reviewer.session.restricted.allow.slice().sort(), ['glob', 'grep', 'read', 'skill'])
    assert.equal(reviewer.session.header.cwd, second.worktree)
  }

  const standardsPrompt = testHarness.prompts.get(ids.standards)
  const specPrompt = testHarness.prompts.get(ids.spec)
  for (const prompt of [standardsPrompt, specPrompt]) {
    assert.match(prompt, new RegExp(`Base ${testHarness.base}`))
    assert.match(prompt, new RegExp(`Candidate ${second.candidate}`))
    assert.match(prompt, /Pinned Verification Evidence/)
    assert.match(prompt, /\$ node --test \[status: ok\]/)
    assert.match(prompt, /retained\.mjs/)
  }
  assert.match(standardsPrompt, /Pinned repository standards/)
  assert.match(standardsPrompt, /Use const for fixed values/)
  assert.match(standardsPrompt, /Code-smell baseline/)
  assert.doesNotMatch(standardsPrompt, /Approved Spec/)
  assert.match(specPrompt, /Approved Spec/)
  assert.match(specPrompt, /Approved Ticket/)
  assert.doesNotMatch(specPrompt, /Use const for fixed values/)
  assert.doesNotMatch(specPrompt, /Code-smell baseline/)
  assert.ok(!standardsPrompt.includes(ids.spec) && !specPrompt.includes(ids.standards))

  const receipt = JSON.parse(await testHarness.call({ action: 'status', id: 'review-resume' }))
  assert.equal(receipt.candidate, second.candidate)
  assert.deepEqual(receipt.sessions, second.sessions)
  assert.equal(receipt.reviews.standards.verdict, 'pass')
  assert.equal(receipt.reviews.spec.verdict, 'pass')
})

test('adopt verifies a manually finished local commit and attaches it to the Ticket', async t => {
  const testHarness = await harness(t, async ({ title }) => {
    if (title === 'manual-ticket Implementer') throw new Error('The Implementer stopped before committing.')
    if (title === 'manual-ticket Verifier') {
      return { text: 'The project checks pass.', commandResults: [{ command: 'npm test', output: 'ok 1\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })

  await testHarness.call({ action: 'start', id: 'manual-ticket', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const failed = await testHarness.settle('manual-ticket', 1)
  assert.equal(failed.status, 'failed')

  git(testHarness.repo, 'switch', '-qc', 'manual-finish', testHarness.base)
  await writeFile(join(testHarness.repo, 'manual.mjs'), 'export const manual = true\n')
  git(testHarness.repo, 'add', 'manual.mjs')
  git(testHarness.repo, '-c', 'user.name=Chief', '-c', 'user.email=chief@local.invalid', 'commit', '-qm', 'Finish the Ticket by hand')
  const manual = git(testHarness.repo, 'rev-parse', 'HEAD')
  git(testHarness.repo, 'switch', '-q', testHarness.targetBranch)

  await assert.rejects(testHarness.call({ action: 'adopt', id: 'manual-ticket', commit: manual, sourceBranch: 'manual-finish' }),
    /explicit confirmation/)
  assert.equal((await testHarness.state('manual-ticket')).attempts.length, 1)
  const receipt = JSON.parse(await testHarness.call({
    action: 'adopt', id: 'manual-ticket', commit: manual, sourceBranch: 'manual-finish', confirm: true,
  }))
  assert.equal(receipt.attempt, 2)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.adopt.commit, manual)
  assert.equal(receipt.adopt.branch, 'manual-finish')
  assert.equal(receipt.adopt.base, testHarness.base)
  assert.equal(receipt.candidate, undefined)

  const adopted = await testHarness.settle('manual-ticket', 2)
  assert.equal(adopted.status, 'delivered', adopted.error)
  assert.equal(adopted.candidate, manual)
  assert.equal(adopted.adopt.commit, manual)
  assert.equal(adopted.adopt.branchTip, manual)
  assert.equal(adopted.checks.commands, 1)
  assert.deepEqual(adopted.skills, [])
  assert.match(adopted.verification, /\$ npm test \[status: ok\]/)
  assert.deepEqual(Object.keys(adopted.reviews).sort(), ['spec', 'standards'])
  assert.equal(adopted.reviews.standards.verdict, 'pass')
  assert.equal(adopted.reviews.spec.verdict, 'pass')
  assert.ok(adopted.sessions.standards && adopted.sessions.spec)
  assert.equal(new Set(Object.values(adopted.sessions)).size, 3)
  for (const role of ['standards', 'spec']) {
    const reviewer = testHarness.sessions.get(adopted.sessions[role])
    assert.equal(reviewer.session.mode, 'read-only')
    assert.equal(reviewer.session.approval, 'never')
    assert.deepEqual(reviewer.session.restricted.allow.slice().sort(), ['glob', 'grep', 'read', 'skill'])
    assert.equal(reviewer.session.header.cwd, adopted.worktree)
  }
  for (const role of ['standards', 'spec']) {
    const prompt = testHarness.prompts.get(adopted.sessions[role])
    assert.match(prompt, new RegExp(`Candidate ${manual}`))
    assert.match(prompt, /Pinned Verification Evidence/)
    assert.match(prompt, /\$ npm test \[status: ok\]/)
    assert.match(prompt, /manual\.mjs/)
  }
  const adoptedStandards = testHarness.prompts.get(adopted.sessions.standards)
  const adoptedSpec = testHarness.prompts.get(adopted.sessions.spec)
  assert.match(adoptedStandards, /Code-smell baseline/)
  assert.doesNotMatch(adoptedStandards, /Approved Spec/)
  assert.match(adoptedSpec, /Approved Spec/)
  assert.doesNotMatch(adoptedSpec, /Code-smell baseline/)
  const adoptedReceipt = JSON.parse(await testHarness.call({ action: 'status', id: 'manual-ticket' }))
  assert.deepEqual(adoptedReceipt.sessions, adopted.sessions)
  assert.equal(adoptedReceipt.verificationCommit, manual)

  const evidence = join(testHarness.home, 'engineering', 'manual-ticket', 'attempt-2')
  assert.match(await readFile(join(evidence, 'verification.md'), 'utf8'), /\$ npm test \[status: ok\]/)
  assert.equal(JSON.parse(await readFile(join(evidence, 'verification.json'), 'utf8')).counts.ok, 1)
  assert.match(await readFile(join(evidence, 'candidate.diff'), 'utf8'), /manual\.mjs/)
  assert.match(await readFile(join(evidence, 'source.md'), 'utf8'), /manual-finish/)
  assert.equal(JSON.parse(await readFile(join(testHarness.home, 'engineering', 'manual-ticket', 'state.json'), 'utf8'))
    .attempts[0].status, 'failed')

  const verifier = testHarness.sessions.get(adopted.sessions.verifier)
  assert.equal(verifier.session.mode, 'workspace-write')
  assert.equal(verifier.session.approval, 'never')
  assert.ok(verifier.session.restricted.allow.includes('bash'))
  assert.ok(!verifier.session.restricted.allow.includes('write'))
  assert.ok(!verifier.session.restricted.allow.includes('edit'))

  const diff = await testHarness.runtime.engineering.diff({ owner: 'main', kind: 'ticket', id: 'manual-ticket' })
  assert.equal(diff.sha, manual)
  assert.equal(diff.diff, `${git(testHarness.repo, 'diff', `${testHarness.base}...${manual}`)}\n`)
})

async function secondProject(fixture) {
  const other = join(fixture.home, 'second')
  git(fixture.repo, 'clone', '-q', '--no-local', fixture.repo, other)
  const repo = await realpath(other)
  await fixture.runtime.engineering.registerProject({ owner: 'main', repo, select: false })
  return repo
}

async function untilSettled(read) {
  const end = Date.now() + 30_000
  do {
    const status = await read()
    if (status.status !== 'running') return status
    await delay(35)
  } while (Date.now() < end)
  throw new Error('Work did not settle.')
}

for (const batch of [false, true]) {
  test('a stale resume cannot reach a same-name ' + (batch ? 'batch member' : 'Ticket') + ' in another project', async t => {
    let implementations = 0
    const f = await harness(t, async ({ title, cwd }) => {
      if (title.endsWith('Implementer')) {
        if (++implementations <= 2) throw new Error('connection lost')
        await writeFile(join(cwd, 'finished.mjs'), 'export const done = true\n')
      }
      return { text: 'Passed', commandResults: [{ command: 'node --test', output: 'ok' }] }
    })
    const second = await secondProject(f)
    const id = 'shared'
    const send = batch ? f.spec : async args => JSON.parse(await f.call(args))
    const read = () => send({ action: 'status', id })
    const member = batch ? { ticketId: 'child' } : {}
    const work = batch ? { tickets: [{ id: 'child', ticket: 'Finish' }] } : { ticket: 'Finish' }
    for (const repo of [f.repo, second]) {
      f.runtime.workDirOf = () => repo
      await send({ action: 'start', id, spec: 'Finish', review: false, ...work })
      const result = await untilSettled(read)
      assert.equal(result.repo, repo)
      assert.equal(result.status, batch ? 'blocked' : 'failed', result.error)
    }
    const resume = { action: 'resume', id, ...member, attempt: 1, confirm: true }
    await assert.rejects(send({ ...resume, repo: f.repo }), /project/i)
    await assert.rejects(send(resume), /project/i)
    await assert.rejects(send({ ...resume, action: 'rework', repo: f.repo }), /project/i)
    for (const action of batch ? ['resume'] : ['adopt', 'retro']) {
      await assert.rejects(send({ action, id, repo: f.repo }), /project/i)
    }
    const before = await read()
    assert.equal((batch ? before.tickets[0] : before).attempt, 1)
    assert.equal(implementations, 2)
    await send({ ...resume, repo: second })
    const after = await untilSettled(read)
    assert.equal(after.status, 'delivered', after.error)
    assert.equal((batch ? after.tickets[0] : after).attempt, 2)
    assert.equal(implementations, 3)
    f.runtime.workDirOf = () => f.repo
    const original = await read()
    assert.equal((batch ? original.tickets[0] : original).attempt, 1)
  })
}

for (const sameBranch of [false, true]) {
  test('redirecting a registered root cannot dispatch work into a clone ' + (sameBranch ? 'with' : 'without') + ' the batch branch', async t => {
    const f = await harness(t, async () => { throw new Error('connection lost') })
    const id = 'batch'
    const { repo } = f
    const read = () => f.spec({ action: 'status', id })
    const start = { action: 'start', id: 'single', spec: 'Update', ticket: 'Update' }
    await f.call(start)
    assert.equal((await f.settle('single', 1)).status, 'failed')
    await f.spec({ action: 'start', id, spec: 'Update module', tickets: [{ id: 'module', ticket: 'Update' }] })
    const before = await untilSettled(read)
    assert.equal(before.status, 'blocked')
    const clone = join(f.home, 'other')
    git(repo, 'clone', '-q', '--single-branch', '--no-local', repo, clone)
    if (sameBranch) git(clone, 'branch', before.branch, f.base)
    const moved = join(f.home, 'original')
    await rename(repo, moved)
    await symlink(clone, repo, 'junction')
    const refs = () => git(clone, 'show-ref')
    const checkouts = () => git(clone, 'worktree', 'list', '--porcelain')
    const prior = { refs: refs(), checkouts: checkouts(), prompts: f.prompts.size }
    const rework = { action: 'rework', id, repo, ticketId: 'module', attempt: 1 }
    const result = await f.spec(rework).catch(error => error)
    if (result.status === 'running') await untilSettled(read)
    assert.deepEqual({ refs: refs(), checkouts: checkouts(), prompts: f.prompts.size }, prior)
    assert.match(result.message ?? '', /project changed/i)
    await assert.rejects(f.spec({ action: 'resume', repo, id }), /project changed/i)
    await assert.rejects(f.call({ ...start, id: 'new-work' }), /project changed/i)
    await assert.rejects(f.call({ action: 'resume', id: start.id, attempt: 1, confirm: true, repo }), /project changed/i)
    await assert.rejects(f.call({ action: 'rework', id: start.id, attempt: 1, repo }), /project changed/i)
    assert.equal((await f.state(start.id)).attempts.length, 1)
    assert.equal(git(moved, 'rev-parse', 'HEAD'), f.base)
    assert.deepEqual({ refs: refs(), checkouts: checkouts(), prompts: f.prompts.size }, prior)
  })
}

for (const merged of [true, false]) {
  test('offline project keeps ' + (merged ? 'merged receipts replayable' : 'unmerged evidence visible without a merge action'), async t => {
    const f = await harness(t, async ({ title, cwd }) => {
      if (title.endsWith('Implementer')) await writeFile(join(cwd, title.split(' ')[0] + '.mjs'), 'export const n = 1\n')
      return { text: 'Checked', commandResults: [{ command: 'node --test', output: 'ok' }] }
    })
    const { repo } = f
    const verify = []
    const clone = join(f.home, 'clone')
    git(repo, 'clone', '-q', '--no-local', repo, clone)
    for (const kind of ['ticket', 'batch']) {
      const id = kind + '-test'
      const send = kind === 'batch' ? f.spec : async args => JSON.parse(await f.call(args))
      const work = kind === 'batch' ? { tickets: [{ id: 'module', ticket: 'Add module' }] } : { ticket: 'Update' }
      const read = () => send({ action: 'status', id })
      const settled = Promise.withResolvers()
      f.runtime.deliver = async () => settled.resolve()
      await send({ action: 'start', id, spec: 'Finish', review: false, ...work })
      await settled.promise
      const receipt = await read()
      assert.equal(receipt.status, 'delivered', receipt.error)
      const expectedCommit = receipt.commit ?? receipt.candidate
      const approve = { action: 'merge', id, repo, confirm: true, expectedCommit }
      const original = merged && (await send(approve)).merge
      verify.push(async () => {
        const stored = await read()
        assert.equal(stored.delivery.state, merged ? 'merged' : 'blocked')
        assert.equal((await f.runtime.engineering.diff({ owner: 'main', kind, id, repo })).sha, expectedCommit)
        if (merged) assert.deepEqual((await send(approve)).merge, original)
        else {
          assert.equal(stored.delivery.unavailable, true)
          await assert.rejects(send({ ...approve, acceptEvidenceFor: expectedCommit }), /project|checkout/i)
        }
      })
    }
    await rename(repo, join(f.home, 'original'))
    await symlink(clone, repo, 'junction')
    await f.restart()
    for (const check of verify) await check()
    const overview = JSON.parse(await f.call({ action: 'overview' }))
    assert.equal(overview.repo, repo)
    assert.equal(overview.tickets.find(item => item.id === 'ticket-test').delivery.state, merged ? 'merged' : 'blocked')
    assert.equal(overview.batches[0].delivery.state, merged ? 'merged' : 'blocked')
    assert.equal(git(clone, 'rev-parse', 'HEAD'), f.base)
  })
}

test('a nested Git project has its own registered identity inside a parent project', async t => {
  const f = await harness(t, async () => { throw new Error('no dispatch expected') })
  const nested = join(f.repo, 'nested')
  git(f.repo, 'clone', '-q', '--no-local', f.repo, nested)
  const owner = 'main'
  await f.runtime.engineering.registerProject({ owner, repo: nested, select: false })
  const inside = join(nested, 'src')
  await mkdir(inside)
  f.runtime.workDirOf = () => inside
  assert.equal((await f.runtime.engineering.state(owner)).activeRepo, nested)
  f.runtime.workDirOf = () => f.repo
  assert.equal((await f.runtime.engineering.state(owner)).activeRepo, f.repo)
})

test('a registered project still owns its source folder when the root is redirected', async t => {
  const f = await harness(t, async () => { throw new Error('no dispatch expected') })
  const { repo } = f
  const second = await secondProject(f)
  const owner = 'main'
  const source = join(repo, 'src')
  await mkdir(source)
  await mkdir(join(second, 'src'))
  await f.runtime.engineering.selectProject({ owner, repo })
  f.runtime.workDirOf = () => source
  const selected = async () => (await f.runtime.engineering.state(owner)).activeRepo
  assert.equal(await selected(), repo)
  await rename(repo, join(f.home, 'original'))
  await symlink(second, repo, 'junction')
  assert.equal(await selected(), repo)
  await f.restart()
  assert.equal(await selected(), repo)
  const start = { action: 'start', id: 'update', spec: 'Change', ticket: 'Update' }
  await assert.rejects(f.call(start), /project changed/i)
  await assert.rejects(f.spec({ ...start, tickets: [{ id: 'child', ticket: 'Update' }] }), /project changed/i)
  assert.equal(f.prompts.size, 0)
  f.runtime.workDirOf = () => join(second, 'src')
  assert.equal(await selected(), second)
})

test('a registered path redirected to another registered project never silently selects the clone', async t => {
  const f = await harness(t, async () => { throw new Error('no dispatch expected') })
  const { repo } = f
  const second = await secondProject(f)
  const engineering = f.runtime.engineering
  const owner = 'main'
  f.runtime.updateBot = async (_id, { workDir }) => { f.runtime.workDirOf = () => workDir }
  await engineering.selectProject({ owner, repo })
  await rename(repo, join(f.home, 'original'))
  await symlink(second, repo, 'junction')
  const refs = git(second, 'show-ref')
  const start = { action: 'start', id: 'update', spec: 'Change', ticket: 'Update' }
  await assert.rejects(f.call(start), /project changed/i)
  await assert.rejects(f.spec({ ...start, tickets: [{ id: 'child', ticket: 'Update' }] }), /project changed/i)
  assert.equal((await engineering.state(owner)).activeRepo, repo)
  await assert.rejects(engineering.selectProject({ owner, repo }), /project changed/i)
  await assert.rejects(engineering.registerProject({ owner, repo }), /project changed/i)
  assert.equal(f.prompts.size, 0)
  assert.equal(git(second, 'show-ref'), refs)

  await f.restart()
  assert.equal((await f.runtime.engineering.state(owner)).activeRepo, repo)
  await assert.rejects(f.call(start), /project changed/i)
  const alias = join(f.home, 'new-alias')
  await symlink(second, alias, 'junction')
  assert.equal((await f.runtime.engineering.selectProject({ owner, repo: alias })).activeRepo, second)
  const result = await f.runtime.engineering.removeProject({ owner, repo })
  assert.deepEqual(result.projects.map(p => p.repo), [second])
  assert.equal(result.activeRepo, second)
  assert.equal(f.runtime.workDirOf(), second)
})

test('merge approval for the same adopted commit cannot cross between clones', async t => {
  const f = await harness(t, async ({ title }) => {
    if (title.endsWith('Implementer')) throw new Error('The external contributor has finished this change.')
    return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const id = 'same-change'
  const sourceBranch = 'external-change'
  git(f.repo, 'switch', '-qc', sourceBranch)
  await writeFile(join(f.repo, 'extern.mjs'), 'export const fixed = true\n')
  git(f.repo, 'add', '.')
  git(f.repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Finish the change')
  const commit = git(f.repo, 'rev-parse', 'HEAD')
  git(f.repo, 'switch', '-q', f.targetBranch)
  const second = await secondProject(f)
  git(second, 'branch', sourceBranch, commit)
  for (const repo of [f.repo, second]) {
    f.runtime.workDirOf = () => repo
    const read = async () => JSON.parse(await f.call({ action: 'status', id }))
    await f.call({ action: 'start', id, spec: 'Fix', ticket: 'Repair', review: false })
    assert.equal((await untilSettled(read)).status, 'failed')
    await f.call({ action: 'adopt', id, repo, commit, sourceBranch, confirm: true })
    const done = await untilSettled(read)
    assert.equal(done.status, 'delivered', done.error)
    assert.equal(done.candidate, commit)
    assert.equal(done.repo, repo)
    assert.equal(done.targetBranch, f.targetBranch)
  }
  const approval = { action: 'merge', id, expectedCommit: commit, confirm: true }
  await assert.rejects(f.call({ ...approval, repo: f.repo }), /project/i)
  await assert.rejects(f.call(approval), /project/i)
  assert.equal(git(second, 'rev-parse', 'HEAD'), f.base)
  await f.call({ ...approval, repo: second })
  assert.equal(git(second, 'rev-parse', 'HEAD^2'), commit)
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.base)
})

test('two projects can independently deliver the same Ticket slug across a restart', async t => {
  let number = 0
  const f = await harness(t, async ({ cwd }) => {
    await writeFile(join(cwd, 'settings.mjs'), `export const setting = ${++number}\n`)
    return { text: 'Done', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const second = await secondProject(f)
  const start = { action: 'start', id: 'settings', spec: 'Settings', ticket: 'Add settings', review: false }
  const read = async () => JSON.parse(await f.call({ action: 'status', id: start.id }))
  const diff = () => f.runtime.engineering.diff({ owner: 'main', kind: 'ticket', id: start.id })
  const a = JSON.parse(await f.call(start))
  assert.equal(a.repo, f.repo)
  f.runtime.workDirOf = () => second
  const b = JSON.parse(await f.call(start))
  assert.equal(b.repo, second)
  assert.notEqual(a.evidence, b.evidence)
  const doneB = await untilSettled(read)
  assert.equal(doneB.status, 'delivered', doneB.error)
  assert.equal((await diff()).sha, doneB.candidate)
  assert.equal(JSON.parse(await f.call(start)).attempt, 1)
  await assert.rejects(f.call({ ...start, ticket: 'Different settings' }), /already used/)
  f.runtime.workDirOf = () => f.repo
  const doneA = await untilSettled(read)
  assert.equal(doneA.status, 'delivered', doneA.error)
  assert.notEqual(doneA.candidate, doneB.candidate)
  assert.equal((await diff()).sha, doneA.candidate)
  // The old alias now points at the other clone.
  await restartFromAlias(f, second, start.id)
  assert.equal((await read()).candidate, doneA.candidate)
  f.runtime.workDirOf = () => second
  assert.equal((await read()).candidate, doneB.candidate)
  const overview = JSON.parse(await f.call({ action: 'overview' }))
  assert.deepEqual(overview.tickets.map(t => t.id), ['settings'])
  await assert.rejects(f.call({ action: 'merge', repo: second, id: start.id, confirm: true, expectedCommit: doneA.candidate }), /candidate.*SHA/i)
  await f.call({ action: 'merge', repo: second, id: start.id, confirm: true, expectedCommit: doneB.candidate })
  assert.equal(git(second, 'rev-parse', 'HEAD^2'), doneB.candidate)
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.base)
})

test('same-name batches keep their members, combined checks and merge in the original project', async t => {
  let n = 0
  const f = await harness(t, async ({ cwd, title }) => {
    if (title.endsWith('Implementer')) await writeFile(join(cwd, 'module.mjs'), `export const n = ${++n}\n`)
    if (title.endsWith('Reviewer')) return pass
    return { text: 'Passed', commandResults: [{ command: 'npm test', output: 'ok' }] }
  })
  const second = await secondProject(f)
  const id = 'feature'
  const args = { action: 'start', id, spec: 'Build module', tickets: [{ id: 'module', ticket: 'Add module' }] }
  const status = () => f.spec({ action: 'status', id })
  const diff = () => f.runtime.engineering.diff({ owner: 'main', kind: 'batch', id })
  const a = await f.spec(args)
  f.runtime.workDirOf = () => second
  const b = await f.spec({ ...args, spec: 'Build a different module' })
  assert.equal(b.repo, second)
  assert.notEqual(a.evidence, b.evidence)
  const checkedB = await untilSettled(status)
  assert.equal(checkedB.status, 'delivered', checkedB.error)
  assert.equal(checkedB.integration.commit, checkedB.commit)
  assert.equal((await diff()).sha, checkedB.commit)
  f.runtime.workDirOf = () => f.repo
  const checkedA = await untilSettled(status)
  assert.equal(checkedA.status, 'delivered', checkedA.error)
  assert.notEqual(checkedA.commit, checkedB.commit)
  assert.notEqual(checkedA.tickets[0].candidate, checkedB.tickets[0].candidate)
  await restartFromAlias(f, second, join('.specs', id), 'module')
  assert.equal((await diff()).sha, checkedA.commit)
  f.runtime.workDirOf = () => second
  const overview = JSON.parse(await f.call({ action: 'overview' }))
  assert.deepEqual(overview.batches.map(b => b.id), [id])
  assert.deepEqual(overview.tickets.map(t => t.id), ['module'])
  assert.equal(overview.tickets[0].integrated, checkedB.tickets[0].commit)
  assert.equal((await status()).commit, checkedB.commit)
  git(second, 'update-ref', 'refs/heads/' + checkedB.branch, f.base)
  const panel = await f.runtime.engineering.state('main')
  const changed = JSON.parse(await f.call({ action: 'overview' }))
  assert.equal(changed.batches[0].delivery.state, 'blocked')
  assert.equal(changed.batches[0].delivery.final, f.base)
  assert.match(changed.batches[0].delivery.reason, /new .*batch/i)
  assert.deepEqual(panel.batches[0].delivery, changed.batches[0].delivery)
  assert.deepEqual((await status()).delivery, changed.batches[0].delivery)
  git(second, 'update-ref', 'refs/heads/' + checkedB.branch, checkedB.commit)
  assert.equal(checkedB.targetBranch, f.targetBranch)
  const approval = { action: 'merge', id, expectedCommit: checkedB.commit, confirm: true }
  await assert.rejects(f.spec({ ...approval, repo: f.repo }), /project/i)
  await assert.rejects(f.spec(approval), /project/i)
  await f.spec({ ...approval, repo: second })
  assert.equal(git(second, 'rev-parse', 'HEAD^2'), checkedB.commit)
  assert.equal(git(second, 'show', '-s', '--format=%s', 'HEAD'), 'Merge batch feature')
  assert.equal(git(second, 'show', '-s', '--format=%s', 'HEAD^2'), 'Integrate ticket module')
  assert.equal(git(second, 'show', '-s', '--format=%s', checkedB.tickets[0].candidate), 'Implement module')
  git(second, 'update-ref', 'refs/heads/' + checkedB.branch, f.base)
  assert.equal((await status()).delivery.final, checkedB.commit)
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.base)
})

test('Git history excludes quoted, ambiguous and sensitive text from private Implementer reports', async t => {
  const reports = [
    'The user said:\n\nGit subject: Quoted title\nGit reason: A private line',
    'Git subject: Bare quote\nGit reason: From private instructions',
    '~~~text\nGit reason: [stdout] SYNTHETIC_TRACE\n~~~',
    'The user said:\nGit subject: Quoted title\nGit reason: A private line',
    'Git subject: First\nGit subject: Second\nGit reason: Duplicate',
    'Git subject: Not final\nGit reason: Quoted\n\nFurther output',
    'Git subject: Ignore this\nGit reason: [stdout] SYNTHETIC_TRACE',
    `Git subject: Fix paths\nGit reason: See ${join(tmpdir(), 'private', 'logs')}`,
    'Git subject: Work locally\nGit reason: PROTECTED_VALUE',
  ]
  const f = await harness(t, async ({ cwd, title }) => {
    const index = Number(title.match(/case-(\d+)/)[1])
    await writeFile(join(cwd, 'value.mjs'), 'export const result = true\n')
    return { text: reports[index], commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  f.runtime.redactSecrets = value => value.replace('PROTECTED_VALUE', '[redacted]')
  for (const index of reports.keys()) {
    const id = `case-${index}`
    await f.call({ action: 'start', id, spec: 'Fix', ticket: 'Check value', review: false })
    const done = await f.settle(id, 1)
    assert.equal(done.status, 'delivered', done.error)
    const message = git(f.repo, 'show', '-s', '--format=%B', done.candidate)
    assert.equal(message, `Implement case ${index}\n\nTicket: ${id}`)
  }
})

test('generated Git messages keep sensitive Ticket identifiers out of fallback text and trailers', async t => {
  const f = await harness(t, async ({ cwd, tools, title }) => {
    if (title.startsWith('local-only ')) {
      await tools.get('engineering_commit_message').execute({ subject: 'Use a meaningful title', reason: 'Explain the change.' })
    }
    await writeFile(join(cwd, 'result.mjs'), 'export const value = ' + (title.startsWith('local-only ') ? 1 : 2) + '\n')
    return { text: 'Checked', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  f.runtime.redactSecrets = text => text.replaceAll('local-only', '[hidden]')
  for (const id of ['local-only', ['sk', 'syntheticfixture'].join('-')]) {
    await f.call({ action: 'start', id, spec: 'Change value', ticket: 'Update', review: false })
    const done = await f.settle(id, 1)
    assert.equal(done.status, 'delivered', done.error)
    const message = git(f.repo, 'show', '-s', '--format=%B', done.candidate)
    assert.ok(!message.includes(id) && !message.includes(id.replaceAll('-', ' ')))
    if (id === 'local-only') assert.match(message, /Use a meaningful title/)
    const receipt = JSON.parse(await f.call({ action: 'merge', id, repo: f.repo, confirm: true, expectedCommit: done.candidate }))
    const merged = git(f.repo, 'show', '-s', '--format=%B', receipt.merge.mergeCommit)
    assert.ok(!merged.includes(id))
    assert.equal(receipt.id, id)
  }
})

test('a safe Ticket stays traceable if expanding its name resembles a credential', async t => {
  const f = await harness(t, async ({ cwd }) => {
    await writeFile(join(cwd, 'settings.mjs'), 'export const enabled = false\n')
    return { text: 'Checked', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const id = 'basic-settings'
  await f.call({ action: 'start', id, spec: 'Options', ticket: 'Add', review: false })
  const done = await f.settle(id, 1)
  assert.equal(done.status, 'delivered', done.error)
  const message = git(f.repo, 'show', '-s', '--format=%B', done.candidate)
  assert.match(message, /\n\nTicket: basic-settings$/)
  assert.doesNotMatch(message, /basic settings/i)
})

test('integration and batch merge notes do not copy a private contributor title or identifiers', async t => {
  const title = 'Source note for local-only'
  const f = await harness(t, async ({ cwd, title: role }) => {
    if (role.endsWith('Implementer')) {
      await writeFile(join(cwd, 'feature.mjs'), 'export const value = true\n')
      git(cwd, 'add', 'feature.mjs')
      git(cwd, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', title)
    }
    return { text: 'Checked', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  f.runtime.redactSecrets = text => text.replaceAll('local-only', '[hidden]')
  git(f.repo, 'config', 'merge.log', 'true')
  const id = ['sk', 'batchfixture'].join('-')
  const settled = Promise.withResolvers()
  f.runtime.deliver = async message => settled.resolve(JSON.parse(message.text.split('\n').at(-1)))
  await f.spec({ action: 'start', id, spec: 'Update', tickets: [{ id: 'local-only', ticket: 'Implement' }], review: false })
  const done = await settled.promise
  assert.equal(done.status, 'delivered', done.error)
  const receipt = await f.spec({ action: 'merge', id, repo: f.repo, confirm: true, expectedCommit: done.commit })
  const subject = commit => git(f.repo, 'show', '-s', '--format=%B', commit)
  assert.equal(subject(done.tickets[0].candidate), title)
  for (const commit of [done.commit, receipt.merge.mergeCommit]) {
    assert.ok(!subject(commit).includes(id))
    assert.doesNotMatch(subject(commit), /local-only/)
  }
})

for (const allowed of [true, false]) {
  test('public messages ' + (allowed ? 'preserve route paths' : 'exclude credential formats known to diagnostics'), async t => {
    const f = await harness(t, async ({ cwd, tools }) => {
      const note = tools.get('engineering_commit_message')
      const subject = 'Update shared navigation'
      const lines = allowed
        ? ['Fix src/app/[status]/page.tsx rendering', 'Fix src/pages/[status].tsx', 'Update src/app/[status]',
          '修复「[status]/page.tsx」，同步「src/app/page.tsx」', '修复 [status].tsx，同步src/app/page.tsx',
          'Fix [status]/page.tsx rendering', 'Fix [status].tsx rendering', 'Fix ./[status]/settings/page.tsx', 'Fix src\\pages\\[status].tsx',
          'Fix src/app/[id]/page.tsx rendering', 'Support src/app/(admin)/page.tsx navigation']
        : ['Authorization: Bearer SYNTHETIC_EXAMPLE', 'API_KEY=SYNTHETIC_EXAMPLE', '[status: ok] SYNTHETIC_TRACE', '[status]/fixture.log/private/trace.txt',
          '[status]/fixture.log（副本）/private/trace.txt', '[status]/fixture.log)/trace.txt', '[stderr] SYNTHETIC_TRACE',
          '\\[stderr] SYNTHETIC_TRACE', '\\[stdout] SYNTHETIC_TRACE', '[stderr]' + join(cwd, 'fixture.log'), '[stdout]' + join(cwd, 'local.log')]
      for (const reason of lines) {
        assert.match(await note.execute({ subject, reason }), allowed ? /^Saved/i : /^Not saved/i)
      }
      await writeFile(join(cwd, 'page.mjs'), 'export const title = "Page"\n')
      return { text: 'OK', commandResults: [{ command: 'node --test', output: 'ok' }] }
    })
    await f.call({ action: 'start', id: 'routes', spec: 'Pages', ticket: 'Fix', review: false })
    const done = await f.settle('routes', 1)
    assert.equal(done.status, 'delivered', done.error)
    const message = git(f.repo, 'show', '-s', '--format=%B', done.candidate)
    assert.equal(message, allowed
      ? 'Update shared navigation\n\nSupport src/app/(admin)/page.tsx navigation\n\nTicket: routes'
      : 'Implement routes\n\nTicket: routes')
  })
}

test('public commit notes stay local to the Implementer and reject unsafe values', async t => {
  const f = await harness(t, async ({ title, cwd, tools }) => {
    const note = tools.get('engineering_commit_message')
    if (title.endsWith('Reviewer')) {
      assert.equal(note, undefined)
      return pass
    }
    assert.ok(note)
    const subject = 'Update settings'
    assert.match(await note.execute({ subject, reason: 'Share src/settings defaults with the UI' }), /^saved/i)
    assert.match(await note.execute({ subject, reason: '改进「设置」；支持 src/配置 与 ./settings。' }), /^saved/i)
    for (const reason of ['[stdout] SYNTHETIC_TRACE', `See "${cwd}"`, 'Read C:\\private', 'PROTECTED_VALUE', 'line\nbreak',
      `修复“${cwd}”的保存问题`, `查看「${cwd}」`, `目录：${cwd}`, `See [${cwd}]`, '查看“C:\\private\\log”',
      '见＂' + cwd + '＂', '见＇C:\\private\\log＇', '目录＝' + cwd, '见，' + cwd, '见\u200b' + cwd]) {
      assert.match(await note.execute({ subject, reason }), /not saved/i)
    }
    await writeFile(join(cwd, 'setting.mjs'), 'export const result = true\n')
    return { text: 'OK', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  f.runtime.redactSecrets = value => value.replace('PROTECTED_VALUE', '[redacted]')
  await f.call({ action: 'start', id: 'settings', spec: 'Fix', ticket: 'Check value' })
  const done = await f.settle('settings', 1)
  assert.equal(done.status, 'delivered', done.error)
  assert.equal(git(f.repo, 'show', '-s', '--format=%B', done.candidate), 'Implement settings\n\nTicket: settings')
})

test('an approved Ticket can skip review and reports the actual evidence before a confirmed merge', async t => {
  const fixture = await harness(t, async ({ title, cwd, tools }) => {
    assert.equal(title, 'small-ticket Implementer')
    const message = tools.get('engineering_commit_message')
    assert.ok(message)
    await message.execute({ subject: 'Enable compact mode', reason: 'Keep the timer readable in narrow windows.' })
    await writeFile(join(cwd, 'small.mjs'), 'export const small = true\n')
    return { text: 'Private work log.\n\nGit subject: Private quote\nGit reason: Omit this.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
  })

  await fixture.call({ action: 'start', id: 'small-ticket', spec: 'Approved Spec', ticket: 'Approved Ticket', review: false })
  const attempt = await fixture.settle('small-ticket', 1)
  assert.equal(attempt.status, 'delivered', attempt.error)
  assert.deepEqual(Object.keys(attempt.sessions), ['implementer'])
  assert.equal(fixture.sessions.get(attempt.sessions.implementer).local.has('engineering_commit_message'), false)
  const receipt = JSON.parse(await fixture.call({ action: 'status', id: 'small-ticket' }))
  assert.equal(receipt.delivery.state, 'ready')
  assert.equal(git(fixture.repo, 'show', '-s', '--format=%B', attempt.candidate),
    'Enable compact mode\n\nKeep the timer readable in narrow windows.\n\nTicket: small-ticket')
  assert.equal(receipt.delivery.reviewRequested, false)
  assert.equal(receipt.delivery.final, attempt.candidate)
  assert.equal(receipt.delivery.reviewed, undefined)
  assert.equal(receipt.delivery.verification, 'recorded')
  assert.equal(receipt.verificationCommit, null, 'ordinary Implementer checks only name the attempt')
  assert.deepEqual(receipt.delivery.axes, { standards: 'missing', spec: 'missing' })
  assert.deepEqual(receipt.delivery.missing, ['standards', 'spec'])
  await assert.rejects(fixture.call({ action: 'merge', repo: fixture.repo, id: 'small-ticket' }), /explicit confirmation/)
  const merged = JSON.parse(await fixture.call({ action: 'merge', repo: fixture.repo, id: 'small-ticket', confirm: true, expectedCommit: attempt.candidate }))
  assert.equal(merged.delivery.state, 'merged')
  assert.equal(merged.delivery.reviewRequested, false)
  assert.equal(merged.delivery.final, attempt.candidate)
  assert.deepEqual(merged.delivery.missing, ['standards', 'spec'])
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD^2'), attempt.candidate)
  assert.equal(git(fixture.repo, 'show', '-s', '--format=%s', 'HEAD'), 'Merge ticket small-ticket')
  assert.match(git(fixture.repo, 'show', '-s', '--format=%b', 'HEAD'), /Enable compact mode/)
})

test('the user can accept failed verification for one exact candidate with explicit confirmation', async t => {
  const fixture = await harness(t, async ({ title, cwd }) => {
    assert.equal(title, 'accepted-gap Implementer')
    await writeFile(join(cwd, 'change.mjs'), 'export const change = true\n')
    return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'fail 1\n[exit code: 1]' }] }
  })
  await fixture.call({ action: 'start', id: 'accepted-gap', spec: 'Approved Spec', ticket: 'Approved Ticket', review: false })
  const attempt = await fixture.settle('accepted-gap', 1)
  assert.equal(attempt.status, 'delivered', attempt.error)
  const receipt = JSON.parse(await fixture.call({ action: 'status', id: 'accepted-gap' }))
  assert.equal(receipt.delivery.state, 'blocked')
  assert.equal(receipt.checks.failedCommands, 1)
  await assert.rejects(fixture.call({ action: 'merge', repo: fixture.repo, id: 'accepted-gap', confirm: true, expectedCommit: attempt.candidate }), /project verification/)
  await assert.rejects(fixture.call({ action: 'merge', repo: fixture.repo, id: 'accepted-gap', acceptEvidenceFor: attempt.candidate }), /explicit confirmation/)
  await assert.rejects(fixture.call({ action: 'merge', repo: fixture.repo, id: 'accepted-gap', confirm: true, expectedCommit: attempt.candidate, acceptEvidenceFor: fixture.base }), /accept.*candidate/i)
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), fixture.base)
  const merged = JSON.parse(await fixture.call({ action: 'merge', repo: fixture.repo, id: 'accepted-gap', confirm: true, expectedCommit: attempt.candidate, acceptEvidenceFor: attempt.candidate }))
  assert.equal(merged.delivery.state, 'merged')
  assert.equal(merged.delivery.verification, 'missing')
  assert.equal(merged.checks.failedCommands, 1)
  assert.equal(merged.merge.acceptedEvidence.candidate, attempt.candidate)
  assert.deepEqual(merged.merge.acceptedEvidence.missing, receipt.delivery.missing)
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD^2'), attempt.candidate)
})

test('accepting a reviewed candidate preserves its rework finding in the merged receipt', async t => {
  const finding = 'change.mjs:1 The public name needs a decision.'
  const fixture = await harness(t, async ({ title, cwd }) => {
    if (title.endsWith('standards Reviewer')) return JSON.stringify({ verdict: 'rework', findings: [finding] })
    if (title.endsWith('spec Reviewer')) return pass
    await writeFile(join(cwd, 'change.mjs'), 'export const change = true\n')
    return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
  })
  await fixture.call({ action: 'start', id: 'accepted-finding', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const attempt = await fixture.settle('accepted-finding', 1)
  assert.equal(attempt.status, 'rework')
  await assert.rejects(fixture.call({ action: 'merge', repo: fixture.repo, id: 'accepted-finding', confirm: true, expectedCommit: attempt.candidate }), /Standards review/)
  const merged = JSON.parse(await fixture.call({
    action: 'merge', repo: fixture.repo, id: 'accepted-finding', confirm: true, expectedCommit: attempt.candidate, acceptEvidenceFor: attempt.candidate,
  }))
  assert.equal(merged.delivery.state, 'merged')
  assert.deepEqual(merged.merge.acceptedEvidence.axes, { standards: 'rework', spec: 'pass' })
  assert.deepEqual(merged.reviews.standards, { verdict: 'rework', findings: [finding] })
  await assert.rejects(fixture.call({ action: 'rework', id: 'accepted-finding', attempt: 1 }), /already has a delivered candidate/)
})

test('large changes and base standards stay readable without injecting the whole evidence into reviews', async t => {
  const changed = `${'x'.repeat(140_000)}\nLast changed line.\n`
  const standards = `${'Follow the public interface.\n'.repeat(1_500)}Last standard.\n`
  const fixture = await harness(t, async ({ title, cwd }) => {
    if (title.endsWith('Reviewer')) return pass
    await writeFile(join(cwd, 'large.txt'), changed)
    return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
  })
  await writeFile(join(fixture.repo, 'CODING_STANDARDS.md'), standards)
  git(fixture.repo, 'add', 'CODING_STANDARDS.md')
  git(fixture.repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Add full standards')
  await fixture.call({ action: 'start', id: 'large-evidence', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const attempt = await fixture.settle('large-evidence', 1)
  assert.equal(attempt.status, 'delivered', attempt.error)
  const receipt = JSON.parse(await fixture.call({ action: 'status', id: 'large-evidence' }))
  const standardsPath = join(receipt.attemptEvidence, 'base-standards.md')
  const diffPath = join(receipt.attemptEvidence, 'candidate.diff')
  const standardsPrompt = fixture.prompts.get(attempt.sessions.standards)
  const specPrompt = fixture.prompts.get(attempt.sessions.spec)
  assert.ok(standardsPrompt.includes(standardsPath))
  assert.ok(!standardsPrompt.includes('Last standard.'))
  assert.ok(!specPrompt.includes(standardsPath))
  assert.ok([standardsPrompt, specPrompt].every(prompt => prompt.includes(diffPath) && !prompt.includes('Last changed line.')))
  assert.ok((await readFile(standardsPath, 'utf8')).includes('Last standard.'))
  const diff = await fixture.runtime.engineering.diff({ owner: 'main', kind: 'ticket', id: 'large-evidence' })
  assert.equal(diff.sha, attempt.candidate)
  assert.equal(diff.diff, await readFile(diffPath, 'utf8'))
  assert.match(diff.diff, /Last changed line\./)
})

for (const provenance of ['delivered', 'branch', 'worktree', 'inferred']) {
  const initial = provenance === 'delivered' ? 'delivered' : 'rework'
  test(`a Ticket keeps tracking its own delivery branch after adopting a later tip (${provenance})`, async t => {
    let review = 0
    const host = await harness(t, async ({ title, cwd }) => {
      if (title.endsWith('Implementer')) await writeFile(join(cwd, 'value.mjs'), 'export const n = 1\n')
      if (title.endsWith('standards Reviewer') && ++review === 1 && initial === 'rework') {
        return JSON.stringify({ verdict: 'rework', findings: ['The original version needs a fix.'] })
      }
      if (title.endsWith('Reviewer')) return pass
      return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
    })
    const id = 'follow-tip'
    const call = async args => JSON.parse(await host.call({ id, ...args }))
    await call({ action: 'start', spec: 'Change', ticket: 'Update value' })
    const first = await host.settle(id, 1)
    assert.equal(first.status, initial)
    let previous = first
    for (const number of [2, 3]) {
      await writeFile(join(first.worktree, 'value.mjs'), `export const n = ${number}\n`)
      git(first.worktree, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qam', 'Update value')
      const commit = git(first.worktree, 'rev-parse', 'HEAD')
      const current = await call({ action: 'status' })
      assert.equal(current.delivery.state, 'blocked')
      assert.equal(current.delivery.final, commit)
      const overview = JSON.parse(await host.call({ action: 'overview' }))
      assert.deepEqual(overview.tickets[0].delivery, current.delivery)
      assert.equal(overview.tickets[0].branch, first.branch)
      await assert.rejects(call({ action: 'merge', repo: host.repo, confirm: true, expectedCommit: previous.candidate,
        acceptEvidenceFor: previous.candidate }), /branch moved/)
      assert.equal(git(host.repo, 'rev-parse', 'HEAD'), host.base)
      const source = {}
      if (number === 2 && provenance === 'branch') source.sourceBranch = first.branch
      if (number === 2 && provenance === 'worktree') source.sourceWorktree = first.worktree
      await call({ action: 'adopt', commit, confirm: true, ...source })
      const next = await host.settle(id, number)
      assert.equal(next.status, 'delivered', next.error)
      assert.equal((await call({ action: 'status' })).branch, first.branch)
      assert.equal(next.verificationCommit, commit)
      assert.notEqual(previous.sessions.standards, next.sessions.standards)
      assert.notEqual(previous.sessions.spec, next.sessions.spec)
      previous = next
    }
    const merged = await call({ action: 'merge', repo: host.repo, confirm: true, expectedCommit: previous.candidate })
    assert.equal(merged.merge.merged, previous.candidate)
    assert.equal(merged.history.length, 3)
  })
}

for (const scenario of ['failed', 'interrupted', 'rework', 'another failed attempt']) {
  test('manual completion on a retained branch keeps its identity after ' + scenario, async t => {
    const anotherAttempt = scenario === 'another failed attempt'
    const state = anotherAttempt ? 'rework' : scenario
    let review = 0
    const f = await harness(t, async ({ title, cwd }) => {
      if (title.endsWith('Implementer')) {
        if (state === 'failed' || (anotherAttempt && review > 0)) throw new Error('connection lost')
        if (state === 'interrupted') throw Object.assign(new Error('stopped'), { endReason: 'cancelled' })
        await writeFile(join(cwd, 'n.mjs'), 'export const n = 0\n')
      }
      if (state === 'rework' && title.endsWith('standards Reviewer') && ++review === 1) {
        return JSON.stringify({ verdict: 'rework', findings: ['Incorrect n.'] })
      }
      if (title.endsWith('Reviewer')) return pass
      return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
    })
    const id = 'manual-in-place'
    const send = async args => JSON.parse(await f.call({ id, ...args }))
    await send({ action: 'start', spec: 'Change', ticket: 'Set n' })
    const first = await f.settle(id, 1)
    assert.equal(first.status, state, first.error)
    if (anotherAttempt) {
      await send({ action: 'rework', attempt: 1 })
      const failed = await f.settle(id, 2)
      assert.equal(failed.status, 'failed')
      assert.notEqual(first.branch, failed.branch)
    }
    const sourceWorktree = scenario === 'rework' ? join(f.home, 'moved') : first.worktree
    if (scenario === 'rework') git(f.repo, 'worktree', 'move', first.worktree, sourceWorktree)
    async function change(value) {
      await writeFile(join(sourceWorktree, 'n.mjs'), 'export const n = ' + value + '\n')
      git(sourceWorktree, 'add', 'n.mjs')
      git(sourceWorktree, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Set n')
      return git(sourceWorktree, 'rev-parse', 'HEAD')
    }
    const commit = await change(1)
    await send({ action: 'adopt', sourceWorktree, commit, confirm: true })
    const adopted = await f.settle(id, anotherAttempt ? 3 : 2)
    assert.equal(adopted.status, 'delivered', adopted.error)
    const later = await change(2)
    const status = await send({ action: 'status' })
    assert.equal(status.delivery.state, 'blocked')
    assert.equal(status.delivery.final, later)
    assert.equal(status.branch, first.branch)
    await assert.rejects(send({ action: 'merge', repo: f.repo, confirm: true, expectedCommit: commit,
      acceptEvidenceFor: commit }), /branch moved/)
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.base)
  })
}

test('an independently finished rework follows its chosen commit, not the rejected Ticket branch', async t => {
  let review = 0
  const host = await harness(t, async ({ title, cwd }) => {
    if (title.endsWith('Implementer')) await writeFile(join(cwd, 'n.mjs'), 'export const n = 1\n')
    if (title.endsWith('standards Reviewer') && ++review === 1) {
      return JSON.stringify({ verdict: 'rework', findings: ['Incorrect n.'] })
    }
    if (title.endsWith('Reviewer')) return pass
    return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const id = 'outside-fix'
  await host.call({ action: 'start', id, spec: 'Update n', ticket: 'Fix n' })
  const first = await host.settle(id, 1)
  assert.equal(first.status, 'rework')
  git(host.repo, 'switch', '-qc', 'outside')
  await writeFile(join(host.repo, 'n.mjs'), 'export const n = 2\n')
  git(host.repo, 'add', 'n.mjs')
  git(host.repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Correct n')
  const commit = git(host.repo, 'rev-parse', 'HEAD')
  git(host.repo, 'switch', '-q', host.targetBranch)
  await host.call({ action: 'adopt', id, sourceBranch: 'outside', commit, confirm: true })
  assert.equal((await host.settle(id, 2)).status, 'delivered')
  const status = JSON.parse(await host.call({ action: 'status', id }))
  assert.equal(status.delivery.state, 'ready')
  assert.equal(status.delivery.final, commit)
})

test('a failed adoption cannot release the original branch when retrying from its worktree', async t => {
  let failed = false
  const f = await harness(t, async ({ title, cwd }) => {
    if (title.endsWith('Implementer')) await writeFile(join(cwd, 'n.mjs'), 'export const n = 1\n')
    if (title.endsWith('Verifier') && !failed) {
      failed = true
      throw new Error('Verifier disconnected')
    }
    if (title.endsWith('Reviewer')) return pass
    return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const id = 'follow-retry'
  const call = async args => JSON.parse(await f.call({ id, ...args }))
  await call({ action: 'start', spec: 'Change', ticket: 'Update value' })
  const first = await f.settle(id, 1)
  async function advance(n) {
    await writeFile(join(first.worktree, 'n.mjs'), `export const n = ${n}\n`)
    git(first.worktree, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qam', 'Refine value')
    return git(first.worktree, 'rev-parse', 'HEAD')
  }
  const second = await advance(2)
  await call({ action: 'adopt', commit: second, confirm: true })
  assert.equal((await f.settle(id, 2)).status, 'failed')
  await f.restart()
  const third = await advance(3)
  const adopt = { action: 'adopt', commit: third, confirm: true, sourceWorktree: first.worktree }
  git(first.worktree, 'branch', 'copied-third', third)
  await assert.rejects(call({ ...adopt, sourceBranch: 'copied-third' }), /source branch must be the Ticket branch/)
  await assert.rejects(call({ action: 'adopt', confirm: true, commit: first.candidate }), /full final branch tip/)
  await call(adopt)
  assert.equal((await f.settle(id, 3)).status, 'delivered')
  const fourth = await advance(4)
  const current = await call({ action: 'status' })
  assert.equal(current.delivery.state, 'blocked')
  assert.equal(current.delivery.final, fourth)
  assert.equal(current.branch, first.branch)
  assert.deepEqual((await f.runtime.engineering.state('main')).tickets[0].delivery, current.delivery)
  await assert.rejects(call({ action: 'merge', repo: f.repo, confirm: true, expectedCommit: third, acceptEvidenceFor: third }), /branch moved/)
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.base)
})

test('a delivered Ticket takes a post-review tip through a failed adoption, resumed verification, fresh dual axes, and merge', async t => {
  let verificationAvailable = false
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'drift-ticket Implementer') {
      await writeFile(join(cwd, 'drift.mjs'), 'export const drift = 1\n')
      return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title === 'drift-ticket Verifier') {
      return { text: 'Verification finished.', commandResults: [{ command: 'node --test',
        output: verificationAvailable ? 'ok\n[exit code: 0]' : 'Git setup failed\n[exit code: 128]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  }, { roster: true })

  await testHarness.call({ action: 'start', id: 'drift-ticket', spec: 'Approved Spec', ticket: 'Approved Ticket' })
  const first = await testHarness.settle('drift-ticket', 1)
  assert.equal(first.status, 'delivered', first.error)
  assert.match(first.verification, /\$ node --test \[status: ok\]/)
  assert.equal(first.reviews.standards.verdict, 'pass')

  // The normal delivered Ticket cannot start a second adopt.
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'drift-ticket', commit: first.candidate, confirm: true }),
    /only for an unmerged Ticket whose branch moved/)

  await writeFile(join(first.worktree, 'drift-follow-up.mjs'), 'export const followUp = true\n')
  git(first.worktree, 'add', 'drift-follow-up.mjs')
  git(first.worktree, '-c', 'user.name=Chief', '-c', 'user.email=chief@local.invalid', 'commit', '-qm', 'Add a follow-up after review')
  const final = git(first.worktree, 'rev-parse', 'HEAD')
  assert.notEqual(final, first.candidate)

  const blocked = JSON.parse(await testHarness.call({ action: 'status', id: 'drift-ticket' }))
  assert.equal(blocked.delivery.state, 'blocked')
  assert.equal(blocked.delivery.final, final)
  assert.equal(blocked.delivery.reviewed, first.candidate)
  await assert.rejects(testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'drift-ticket', confirm: true, expectedCommit: first.candidate }), error =>
    error.message.includes(final) && /project verification/.test(error.message)
      && /Standards review/.test(error.message) && /Spec review/.test(error.message))
  await assert.rejects(testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'drift-ticket', confirm: true, expectedCommit: first.candidate, acceptEvidenceFor: first.candidate }),
    /branch moved/)
  assert.equal((await testHarness.state('drift-ticket')).attempts.length, 1)

  // Another branch can point at the earlier reviewed A, but the drift gate only
  // accepts the Ticket branch's current final tip.
  git(first.worktree, 'branch', 'older-reviewed-alias', first.candidate)
  await assert.rejects(testHarness.call({
    action: 'adopt', id: 'drift-ticket', commit: first.candidate, sourceBranch: 'older-reviewed-alias', confirm: true,
  }), /branch tip|final SHA|source branch/)
  assert.equal((await testHarness.state('drift-ticket')).attempts.length, 1)

  // Naming the final tip from a different source branch is not the Ticket branch.
  git(first.worktree, 'branch', 'copied-final', final)
  await assert.rejects(testHarness.call({
    action: 'adopt', id: 'drift-ticket', commit: final, sourceBranch: 'copied-final', confirm: true,
  }), /Ticket branch|source branch/)
  assert.equal((await testHarness.state('drift-ticket')).attempts.length, 1)

  const receipt = JSON.parse(await testHarness.call({
    action: 'adopt', id: 'drift-ticket', commit: final, sourceBranch: first.branch, sourceWorktree: first.worktree, confirm: true,
  }))
  assert.equal(receipt.attempt, 2)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.adopt.commit, final)
  assert.equal(receipt.adopt.branch, first.branch)
  assert.equal(receipt.adopt.branchTip, final)

  const failed = await testHarness.settle('drift-ticket', 2)
  assert.equal(failed.candidate, final)
  assert.equal(failed.checks.failedCommands, 1)
  assert.deepEqual(failed.reviews, {})
  await assert.rejects(testHarness.call({ action: 'resume', id: 'drift-ticket', attempt: 2 }), /explicit confirmation/)
  verificationAvailable = true
  const continuing = JSON.parse(await testHarness.call({ action: 'resume', id: 'drift-ticket', attempt: 2, confirm: true }))
  assert.equal(continuing.attempt, 3)
  assert.equal(continuing.continuation.sourceAttempt, 2)
  assert.equal(continuing.adopt.commit, final)
  assert.equal(continuing.adopt.branch, first.branch)

  const resumed = await testHarness.settle('drift-ticket', 3)
  assert.equal(resumed.status, 'delivered', resumed.error)
  assert.equal(resumed.candidate, final)
  assert.equal(resumed.verificationCommit, final)
  assert.equal(resumed.sessions.verifier, failed.sessions.verifier)
  assert.equal(resumed.worktree, failed.worktree)
  assert.equal(resumed.bots.verifier, failed.bots.verifier)
  assert.equal(resumed.checks.commands, 1)
  assert.equal(resumed.checks.failedCommands, 0)
  assert.match(resumed.verification, /\$ node --test \[status: ok\]/)
  for (const role of ['standards', 'spec']) {
    assert.equal(resumed.reviews[role].verdict, 'pass')
    assert.notEqual(resumed.sessions[role], first.sessions[role])
  }

  const settled = JSON.parse(await testHarness.call({ action: 'status', id: 'drift-ticket' }))
  assert.equal(settled.candidate, final)
  assert.equal(settled.delivery.state, 'ready')
  assert.equal(settled.delivery.final, final)
  assert.equal(settled.history.length, 3)
  assert.equal(settled.history[0].candidate, first.candidate)
  assert.equal(settled.history[0].reviews.standards.verdict, 'pass')
  assert.equal(settled.history[0].sessions.standards, first.sessions.standards)
  assert.equal(settled.history[1].candidate, final)
  assert.match(settled.history[1].error, /did not pass the project verification/)
  assert.equal((await testHarness.state('drift-ticket')).attempts[1].checks.failedCommands, 1)

  await assert.rejects(testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'drift-ticket', confirm: true, expectedCommit: first.candidate }), /candidate.*SHA/i)
  assert.equal(git(testHarness.repo, 'rev-parse', 'HEAD'), testHarness.base)
  const merged = JSON.parse(await testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'drift-ticket', confirm: true, expectedCommit: final }))
  assert.equal(merged.merge.merged, final)
  assert.equal(merged.merge.alreadyMerged, false)
  assert.equal(merged.delivery.state, 'merged')
  assert.equal(git(testHarness.repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit), `${testHarness.base} ${final}`)
  const replay = JSON.parse(await testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'drift-ticket', confirm: true, expectedCommit: final }))
  assert.equal(replay.merge.mergeCommit, merged.merge.mergeCommit)
  const resumeReplay = JSON.parse(await testHarness.call({ action: 'resume', id: 'drift-ticket', attempt: 2, confirm: true }))
  assert.equal(resumeReplay.attempt, 3)
  await assert.rejects(testHarness.call({ action: 'resume', id: 'drift-ticket', attempt: 3, confirm: true }), /delivered candidate/)
  assert.equal((await testHarness.state('drift-ticket')).attempts.length, 3)
})

test('both review axes still check the pinned candidate after the daily checkout moves', async t => {
  let moved
  const switched = new Promise(resolve => { moved = resolve })
  let moving = false
  let testHarness
  testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'switch-ticket Implementer') {
      await writeFile(join(cwd, 'candidate.mjs'), 'export const candidate = true\n')
      return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) {
      if (!moving) {
        moving = true
        git(testHarness.repo, 'switch', '-qc', 'daily-work')
        moved()
      }
      await switched
      const content = await readFile(join(cwd, 'candidate.mjs'), 'utf8')
      return { text: content.includes('candidate = true')
        ? pass
        : JSON.stringify({ verdict: 'rework', findings: ['The review no longer saw the pinned candidate.'] }) }
    }
    throw new Error(`Unexpected Session ${title}`)
  })

  await testHarness.call({ action: 'start', id: 'switch-ticket', spec: 'Spec', ticket: 'Ticket' })
  const attempt = await testHarness.settle('switch-ticket', 1)
  assert.equal(attempt.status, 'delivered', attempt.error)
  assert.equal(git(testHarness.repo, 'symbolic-ref', '--short', 'HEAD'), 'daily-work')
  assert.match(git(testHarness.repo, 'show', `${attempt.candidate}:candidate.mjs`), /candidate = true/)
  await assert.rejects(readFile(join(testHarness.repo, 'candidate.mjs'), 'utf8'), { code: 'ENOENT' })
  for (const role of ['standards', 'spec']) {
    assert.match(testHarness.prompts.get(attempt.sessions[role]), /candidate\.mjs/)
  }
})

test('the single batch receipt includes member review advice even without final review', async t => {
  const suggestions = ['count.mjs:1 consider a descriptive name when another counter is added.']
  const f = await harness(t, async ({ title, cwd }) => {
    if (title.endsWith('Implementer')) await writeFile(join(cwd, 'count.mjs'), 'export const n = 1\n')
    if (title.endsWith('standards Reviewer')) return JSON.stringify({ verdict: 'pass', findings: [], suggestions })
    if (title.endsWith('spec Reviewer')) return pass
    return { text: 'Verified', commandResults: [{ command: 'node --test', output: 'ok' }] }
  })
  const settled = Promise.withResolvers()
  f.runtime.deliver = async message => {
    f.deliveries.push(message)
    settled.resolve()
  }
  const id = 'count-batch'
  await f.spec({ action: 'start', id, spec: 'Count', review: false,
    tickets: [{ id: 'count', ticket: 'Add a count', review: true }] })
  await settled.promise
  const status = await f.spec({ action: 'status', id })
  assert.equal(status.status, 'delivered', status.error)
  assert.equal(f.deliveries.length, 1)
  const receipt = JSON.parse(f.deliveries[0].text.split('\n').at(-1))
  assert.deepEqual(receipt.tickets, status.tickets)
  assert.equal(receipt.reviewRequested, false)
  assert.deepEqual(receipt.reviews, {})
  const [member] = receipt.tickets
  assert.equal(member.id, 'count')
  assert.equal(member.attempt, 1)
  assert.equal(member.candidate, (await f.settle('count', 1)).candidate)
  assert.deepEqual(member.reviews?.standards?.suggestions, suggestions)
  assert.equal(member.reviews.spec.verdict, 'pass')
})

test('a review rework starts a new candidate SHA and a fresh reviewer pair', async t => {
  let implementations = 0
  let standardsReviews = 0
  const finding = 'ROUND-ONE-FINDING: use const for the prefix.'
  const suggestions = ['round-two.mjs:1 consider a more descriptive variable if more rounds are added.']
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'round-ticket Implementer') {
      implementations += 1
      const file = implementations === 1 ? 'round-one.mjs' : 'round-two.mjs'
      await writeFile(join(cwd, file), `export const round = ${implementations}\n`)
      return { text: `Round ${implementations} finished.`, commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title === 'round-ticket standards Reviewer') {
      standardsReviews += 1
      return { text: standardsReviews === 1 ? JSON.stringify({ verdict: 'rework', findings: [finding], suggestions: ['OPTIONAL-LATER'] })
        : JSON.stringify({ verdict: 'pass', findings: [], suggestions }) }
    }
    if (title === 'round-ticket spec Reviewer') return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })

  await testHarness.call({ action: 'start', id: 'round-ticket', spec: 'Spec', ticket: 'Ticket' })
  const first = await testHarness.settle('round-ticket', 1)
  assert.equal(first.status, 'rework')
  assert.equal(first.reviews.standards.verdict, 'rework')
  assert.ok(first.candidate)
  await testHarness.call({ action: 'rework', id: 'round-ticket', attempt: 1 })
  const second = await testHarness.settle('round-ticket', 2)
  assert.equal(second.status, 'delivered', second.error)
  assert.notEqual(second.candidate, first.candidate)

  const firstReviews = [first.sessions.standards, first.sessions.spec]
  const secondReviews = [second.sessions.standards, second.sessions.spec]
  assert.equal(new Set([...firstReviews, ...secondReviews]).size, 4)
  assert.ok(firstReviews.every(id => !secondReviews.includes(id)))
  assert.match(testHarness.prompts.get(second.sessions.implementer), /Previous attempt to address/)
  const prompt = testHarness.prompts.get(second.sessions.implementer)
  assert.match(prompt, /ROUND-ONE-FINDING/)
  assert.match(prompt, /regression test.*expected result.*one-off/i)
  assert.doesNotMatch(prompt, /OPTIONAL-LATER/)
  assert.ok(prompt.includes(first.candidate), 'rework identifies the previous reviewed snapshot')
  assert.ok(prompt.includes(testHarness.base), 'the point of comparison is the approved base')
  assert.equal(git(second.worktree, 'rev-parse', 'HEAD^'), testHarness.base)
  for (const id of secondReviews) {
    const prompt = testHarness.prompts.get(id)
    assert.match(prompt, new RegExp(`Candidate ${second.candidate}`))
    assert.doesNotMatch(prompt, /ROUND-ONE-FINDING/)
    assert.ok(!prompt.includes(first.candidate))
  }

  const receipt = JSON.parse(await testHarness.call({ action: 'status', id: 'round-ticket' }))
  assert.deepEqual(receipt.sessions, second.sessions)
  assert.deepEqual(receipt.reviews.standards.suggestions, suggestions)
  assert.equal(receipt.delivery.state, 'ready')
  assert.deepEqual(receipt.delivery.missing, [])
  assert.equal(receipt.reviews.standards.verdict, 'pass')
  assert.equal(receipt.reviews.spec.verdict, 'pass')
  assert.equal(receipt.history[0].candidate, first.candidate)
  assert.deepEqual(receipt.history[0].sessions, first.sessions)
  assert.equal(receipt.history[0].reviews.standards.verdict, 'rework')
  assert.deepEqual(receipt.history[1].sessions, second.sessions)
  assert.equal(receipt.history[1].reviews.spec.verdict, 'pass')
})

test('resume accepts an old record that kept only its worktree and flags the missing verification', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'old-ticket Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The previous Host stopped this attempt.')
      }
      await writeFile(join(cwd, 'finished.mjs'), 'export const finished = true\n')
      return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'old-ticket', spec: 'Spec', ticket: 'Ticket' })
  const failed = await testHarness.settle('old-ticket', 1)
  assert.equal(failed.status, 'failed')

  const statePath = join(testHarness.home, 'engineering', 'old-ticket', 'state.json')
  const state = await testHarness.state('old-ticket')
  state.attempts[0] = { number: 1, status: 'interrupted', stage: 'implementation', worktree: state.attempts[0].worktree }
  await writeFile(statePath, JSON.stringify(state))
  await rm(join(testHarness.home, 'engineering', 'old-ticket', 'attempt-1'), { recursive: true, force: true })

  const receipt = JSON.parse(await testHarness.call({ action: 'resume', id: 'old-ticket', attempt: 1, confirm: true }))
  assert.equal(receipt.continuation.sourceRunId, null)
  assert.match(receipt.continuation.branch, /^engineering\//)
  assert.equal(receipt.continuation.rerunVerification, true)
  assert.deepEqual(receipt.continuation.evidence, {
    'implementer.md': false, 'verification.md': false, 'verification.json': false, 'candidate.diff': false,
  })
  assert.deepEqual(receipt.continuation.retainedFiles, ['retained.mjs'])

  const second = await testHarness.settle('old-ticket', 2)
  assert.equal(second.status, 'delivered', second.error)
  assert.equal(second.worktree, state.attempts[0].worktree)
  assert.match(git(testHarness.repo, 'show', `${second.candidate}:retained.mjs`), /retained = true/)
  assert.match(await readFile(join(testHarness.home, 'engineering', 'old-ticket', 'attempt-2', 'verification.md'), 'utf8'),
    /node --test \[status: ok\]/)
})

test('duplicate and stale resume requests settle on the current attempt without starting another run', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'dup-ticket Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The Implementer stopped before committing.')
      }
      await writeFile(join(cwd, 'finished.mjs'), 'export const finished = true\n')
      await gate
      return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'dup-ticket', spec: 'Spec', ticket: 'Ticket' })
  await testHarness.settle('dup-ticket', 1)

  const first = JSON.parse(await testHarness.call({ action: 'resume', id: 'dup-ticket', attempt: 1, confirm: true }))
  assert.equal(first.attempt, 2)
  assert.equal(first.status, 'running')
  const duplicate = JSON.parse(await testHarness.call({ action: 'resume', id: 'dup-ticket', attempt: 1 }))
  assert.equal(duplicate.attempt, 2)
  assert.equal(duplicate.status, 'running')
  await assert.rejects(testHarness.call({ action: 'resume', id: 'dup-ticket', attempt: 99, confirm: true }), /Attempt 2 is current/)
  await assert.rejects(testHarness.call({ action: 'resume', id: 'dup-ticket', attempt: 1 }, testHarness.workerAgent), /Main Bot/)
  assert.equal((await testHarness.state('dup-ticket')).attempts.length, 2)

  release()
  const delivered = await testHarness.settle('dup-ticket', 2)
  assert.equal(delivered.status, 'delivered', delivered.error)
  const replay = JSON.parse(await testHarness.call({ action: 'resume', id: 'dup-ticket', attempt: 1 }))
  assert.equal(replay.attempt, 2)
  assert.equal(replay.status, 'delivered')
  assert.equal((await testHarness.state('dup-ticket')).attempts.length, 2)
})

test('resume refuses an attempt that is still running', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const testHarness = await harness(t, async ({ title }) => {
    if (title === 'running-ticket Implementer') {
      await gate
      throw new Error('The attempt stopped.')
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'running-ticket', spec: 'Spec', ticket: 'Ticket' })
  await assert.rejects(testHarness.call({ action: 'resume', id: 'running-ticket', attempt: 1, confirm: true }),
    /still running/)
  assert.equal((await testHarness.state('running-ticket')).attempts.length, 1)
  release()
  const failed = await testHarness.settle('running-ticket', 1)
  assert.equal(failed.status, 'failed')
})

test('a resumed attempt needs its own project verification evidence', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'evidence-ticket Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The first attempt stopped.')
      }
      if (implementations === 2) {
        await writeFile(join(cwd, 'finished.mjs'), 'export const finished = true\n')
        return { text: 'Finished without running a check.' }
      }
      await writeFile(join(cwd, 'verified.mjs'), 'export const verified = true\n')
      return { text: 'Verified.', commandResults: [{ command: 'node --test index.test.mjs', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'evidence-ticket', spec: 'Spec', ticket: 'Ticket' })
  const first = await testHarness.settle('evidence-ticket', 1)
  await testHarness.call({ action: 'resume', id: 'evidence-ticket', attempt: 1, confirm: true })
  const second = await testHarness.settle('evidence-ticket', 2)
  assert.equal(second.status, 'failed')
  assert.match(second.error, /verification evidence/)
  assert.equal(second.candidate, undefined)
  assert.equal(second.worktree, first.worktree)
  assert.match(await readFile(join(testHarness.home, 'engineering', 'evidence-ticket', 'attempt-2', 'verification.md'), 'utf8'),
    /No shell verification commands/)

  const receipt = JSON.parse(await testHarness.call({ action: 'resume', id: 'evidence-ticket', attempt: 2, confirm: true }))
  assert.equal(receipt.attempt, 3)
  const third = await testHarness.settle('evidence-ticket', 3)
  assert.equal(third.status, 'delivered', third.error)
  assert.equal(third.worktree, first.worktree)
  for (const name of ['retained.mjs', 'finished.mjs', 'verified.mjs']) {
    assert.match(git(testHarness.repo, 'show', `${third.candidate}:${name}`), /true/)
  }
})

test('a failed continuation can resume again in the same worktree with all retained work', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'retry-ticket Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'first.mjs'), 'export const first = 1\n')
        throw new Error('First attempt stopped.')
      }
      if (implementations === 2) {
        await writeFile(join(cwd, 'second.mjs'), 'export const second = 2\n')
        throw new Error('The continuation stopped too.')
      }
      await writeFile(join(cwd, 'third.mjs'), 'export const third = 3\n')
      return { text: 'Finished.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'retry-ticket', spec: 'Spec', ticket: 'Ticket' })
  const first = await testHarness.settle('retry-ticket', 1)
  assert.equal(first.status, 'failed')

  await testHarness.call({ action: 'resume', id: 'retry-ticket', attempt: 1, confirm: true })
  const second = await testHarness.settle('retry-ticket', 2)
  assert.equal(second.status, 'failed')
  assert.match(second.error, /continuation stopped too/)
  assert.equal(second.worktree, first.worktree)

  const receipt = JSON.parse(await testHarness.call({ action: 'resume', id: 'retry-ticket', attempt: 2, confirm: true }))
  assert.equal(receipt.attempt, 3)
  assert.equal(receipt.continuation.sourceAttempt, 2)
  const third = await testHarness.settle('retry-ticket', 3)
  assert.equal(third.status, 'delivered', third.error)
  assert.equal(third.worktree, first.worktree)
  for (const name of ['first.mjs', 'second.mjs', 'third.mjs']) {
    assert.ok(git(testHarness.repo, 'show', `${third.candidate}:${name}`).includes(name.replace('.mjs', '')))
  }
  const state = await testHarness.state('retry-ticket')
  assert.equal(state.attempts.length, 3)
  assert.equal(state.attempts[1].status, 'failed')
  assert.equal(state.attempts[2].continuation.sourceAttempt, 2)
  assert.ok(await readFile(join(testHarness.home, 'engineering', 'retry-ticket', 'attempt-2', 'verification.md'), 'utf8'))
})

test('resume refuses a retained worktree with a symlink escape or that is gone', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'unsafe-ticket Implementer') {
      implementations += 1
      await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
      throw new Error('The attempt stopped.')
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'unsafe-ticket', spec: 'Spec', ticket: 'Ticket' })
  const failed = await testHarness.settle('unsafe-ticket', 1)
  assert.equal(failed.status, 'failed')
  const outside = join(testHarness.home, 'outside.txt')
  await writeFile(outside, 'outside\n')
  await symlink(outside, join(failed.worktree, 'escape.txt'))
  await assert.rejects(testHarness.call({ action: 'resume', id: 'unsafe-ticket', attempt: 1, confirm: true }), /regular file/)
  assert.equal((await testHarness.state('unsafe-ticket')).attempts.length, 1)

  await rm(join(failed.worktree, 'escape.txt'))
  await rm(failed.worktree, { recursive: true, force: true })
  await assert.rejects(testHarness.call({ action: 'resume', id: 'unsafe-ticket', attempt: 1, confirm: true }), /missing/)
  assert.equal((await testHarness.state('unsafe-ticket')).attempts.length, 1)
  assert.equal(implementations, 1)
})

test('rework still starts a fresh attempt from the Ticket base without the retained worktree', async t => {
  let implementations = 0
  const testHarness = await harness(t, async ({ title, cwd }) => {
    if (title === 'rework-ticket Implementer') {
      implementations += 1
      if (implementations === 1) {
        await writeFile(join(cwd, 'retained.mjs'), 'export const retained = true\n')
        throw new Error('The first attempt stopped.')
      }
      await writeFile(join(cwd, 'fresh.mjs'), 'export const fresh = true\n')
      return { text: 'Fresh work.', commandResults: [{ command: 'node --test', output: 'ok\n[exit code: 0]' }] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'rework-ticket', spec: 'Spec', ticket: 'Ticket' })
  const first = await testHarness.settle('rework-ticket', 1)

  const receipt = JSON.parse(await testHarness.call({ action: 'rework', id: 'rework-ticket', attempt: 1 }))
  assert.equal(receipt.attempt, 2)
  assert.equal(receipt.continuation, undefined)
  const second = await testHarness.settle('rework-ticket', 2)
  assert.equal(second.status, 'delivered', second.error)
  assert.notEqual(second.worktree, first.worktree)
  assert.equal(git(testHarness.repo, 'rev-parse', `${second.candidate}^`), testHarness.base)
  assert.doesNotMatch(git(testHarness.repo, 'ls-tree', '--name-only', second.candidate), /retained\.mjs/)
  assert.match(git(testHarness.repo, 'show', `${second.candidate}:fresh.mjs`), /fresh = true/)
})

test('adopt checks local provenance and retains a candidate with failed verification for explicit acceptance', async t => {
  const verifier = { fail: false }
  const testHarness = await harness(t, async ({ title }) => {
    if (title === 'adopt-ticket Implementer') throw new Error('The Implementer stopped before committing.')
    if (title === 'adopt-ticket Verifier') {
      return { text: 'Verification done.', commandResults: [
        { command: 'npm test', output: verifier.fail ? 'fail 1\n[exit code: 1]' : 'ok\n[exit code: 0]' },
        { command: 'npm run lint', output: 'ok\n[exit code: 0]' },
      ] }
    }
    if (title.endsWith('Reviewer')) return { text: pass }
    throw new Error(`Unexpected Session ${title}`)
  })
  await testHarness.call({ action: 'start', id: 'adopt-ticket', spec: 'Spec', ticket: 'Ticket' })
  await testHarness.settle('adopt-ticket', 1)

  const other = join(testHarness.home, 'other-project')
  await mkdir(other)
  await writeFile(join(other, 'other.mjs'), 'export const other = true\n')
  git(other, 'init', '-q')
  git(other, 'add', '.')
  git(other, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Other')
  const foreign = git(other, 'rev-parse', 'HEAD')
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: foreign, confirm: true }), /not found/)

  const emptyTree = git(testHarness.repo, 'hash-object', '-t', 'tree', '/dev/null')
  const unrelated = execFileSync('git', ['-C', testHarness.repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid',
    'commit-tree', emptyTree, '-m', 'Unrelated'], { encoding: 'utf8' }).trim()
  git(testHarness.repo, 'update-ref', 'refs/heads/unrelated', unrelated)
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: unrelated, sourceBranch: 'unrelated', confirm: true }),
    /descend from the Ticket base/)

  git(testHarness.repo, 'switch', '-qc', 'dangling', testHarness.base)
  await writeFile(join(testHarness.repo, 'dangling.mjs'), 'export const dangling = true\n')
  git(testHarness.repo, 'add', 'dangling.mjs')
  git(testHarness.repo, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'Dangling')
  const dangling = git(testHarness.repo, 'rev-parse', 'HEAD')
  git(testHarness.repo, 'switch', '-q', testHarness.targetBranch)
  git(testHarness.repo, 'update-ref', '-d', 'refs/heads/dangling')
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: dangling, confirm: true }),
    /Supply the local branch or worktree/)

  git(testHarness.repo, 'switch', '-qc', 'manual-fail', testHarness.base)
  await writeFile(join(testHarness.repo, 'fail.mjs'), 'export const fail = true\n')
  git(testHarness.repo, 'add', 'fail.mjs')
  git(testHarness.repo, '-c', 'user.name=Chief', '-c', 'user.email=chief@local.invalid', 'commit', '-qm', 'Manual work')
  const failing = git(testHarness.repo, 'rev-parse', 'HEAD')
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: failing, sourceBranch: testHarness.targetBranch, confirm: true }),
    /not on the source branch/)
  git(testHarness.repo, 'switch', '-q', testHarness.targetBranch)
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: failing, sourceWorktree: testHarness.repo, confirm: true }),
    /not at the manual completion/)

  verifier.fail = true
  const receipt = JSON.parse(await testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: failing, sourceBranch: 'manual-fail', confirm: true }))
  assert.equal(receipt.attempt, 2)
  const failed = await testHarness.settle('adopt-ticket', 2)
  assert.equal(failed.status, 'delivered')
  assert.equal(failed.candidate, failing)
  assert.equal(failed.adopt.commit, failing)
  assert.match(failed.error, /did not pass the project verification/)
  assert.deepEqual(failed.reviews, {})
  assert.equal(failed.checks.failedCommands, 1)
  const failedEvidence = join(testHarness.home, 'engineering', 'adopt-ticket', 'attempt-2')
  assert.match(await readFile(join(failedEvidence, 'verification.md'), 'utf8'), /\[status: failed \(exit 1\)\]/)
  assert.match(await readFile(join(failedEvidence, 'candidate.diff'), 'utf8'), /fail\.mjs/)

  const replay = JSON.parse(await testHarness.call({ action: 'adopt', id: 'adopt-ticket', commit: failing, sourceBranch: 'manual-fail' }))
  assert.equal(replay.attempt, 2)
  assert.equal(replay.status, 'delivered')
  assert.equal(replay.verificationCommit, failing)
  assert.equal(replay.delivery.state, 'blocked')
  assert.equal((await testHarness.state('adopt-ticket')).attempts.length, 2)
  await assert.rejects(testHarness.call({ action: 'adopt', id: 'missing-ticket', commit: failing, sourceBranch: 'manual-fail' }),
    /No engineering Ticket/)
  await assert.rejects(testHarness.call({ action: 'merge', repo: testHarness.repo, id: 'adopt-ticket', confirm: true, expectedCommit: failing }), /project verification/)
  const accepted = JSON.parse(await testHarness.call({
    action: 'merge', repo: testHarness.repo, id: 'adopt-ticket', confirm: true, expectedCommit: failing, acceptEvidenceFor: failing,
  }))
  assert.equal(accepted.merge.acceptedEvidence.candidate, failing)
  assert.equal(git(testHarness.repo, 'rev-parse', 'HEAD^2'), failing)
})
