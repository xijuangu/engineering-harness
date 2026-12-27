import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import * as spec from '../src/host/engineering-spec.js'
import { install } from '../src/host/engineering.js'
import { openCheckout, projectBase } from '../src/host/engineering-worktree.js'

const a = { id: 'alpha', ticket: 'Project code', blockedBy: [] }
const b = { id: 'beta', ticket: 'Issue number', blockedBy: [] }
const c = { id: 'combined', ticket: 'Combine the parser', blockedBy: ['alpha', 'beta'] }
const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()

test('approved batch Tickets keep an acyclic graph without file allowlists', () => {
  const tickets = spec.approvedTickets([c, a, { ...b, review: true }])
  assert.deepEqual(tickets.map(ticket => [ticket.id, ticket.blockedBy]), [
    ['combined', ['alpha', 'beta']], ['alpha', []], ['beta', []],
  ])
  assert.equal(tickets[2].review, true)
  assert.throws(() => spec.approvedTickets([a, a]), /duplicate/i)
  assert.throws(() => spec.approvedTickets([a, c]), /unknown dependency/i)
  assert.throws(() => spec.approvedTickets([{ ...a, blockedBy: ['beta'] }, { ...b, blockedBy: ['alpha'] }]), /cycle/i)
})

test('a verified pending merge recovers once when the Git branch already contains it', async () => {
  const pending = { id: 'alpha', attempt: 1, candidate: 'candidate', commit: 'verified-merge' }
  const batch = { pending, integrated: {}, failures: {} }
  const isAncestor = async (ancestor, tip) => ancestor === 'verified-merge' && tip === 'newer-tip'
  assert.equal(await spec.reconcileIntegration(batch, 'newer-tip', isAncestor), true)
  assert.deepEqual(batch.integrated.alpha, pending)
  assert.equal(batch.pending, undefined)
  assert.equal(await spec.reconcileIntegration(batch, 'newer-tip', assert.fail), false)

  const unchanged = { pending, integrated: {}, failures: {} }
  assert.equal(await spec.reconcileIntegration(unchanged, 'old-tip', isAncestor), true)
  assert.deepEqual(unchanged.integrated, {})
  assert.equal(unchanged.pending, undefined)
})

async function openProject(t, { files = {}, setup = install } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-spec-state-'))
  // The registry and projectBase both supply physical Git roots to installSpec.
  const repo = join(await realpath(home), 'project')
  const tools = new Map()
  let dispose
  t.after(async () => {
    await dispose?.()
    // Windows can briefly hold the working directory of an aborted Git process.
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await mkdir(repo)
  await writeFile(join(repo, 'CODING_STANDARDS.md'), 'Keep output verifiable.\n')
  await Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(repo, name), contents)))
  const git = (...args) => gitAt(repo, ...args)
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  const config = { repo, worktrees: join(home, 'worktrees') }
  const rt = {
    home, config: { engineering: config },
    chatOwners: new Map([['main-chat', 'main'], ['other-chat', 'other']]), isMain: id => ['main', 'other'].includes(id),
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true,
    warn() {}, deliver: async () => {},
    ctx: {
      tools: { register(definition) { tools.set(definition.name, definition) }, guard() {} },
      on() {},
      effect(callback) { dispose = callback() ?? dispose },
      workspaceRegistry: { archiveSession: async () => {} },
    },
  }
  dispose = setup(rt, git) ?? dispose
  const call = (args, id = 'main-chat') => tools.get('engineering_spec').execute(args, {
    signal: new AbortController().signal, agent: { id, session: { requestHeader: () => ({ config: { provider: 'mock', model: 'model' } }) } },
  })
  return { home, repo, git, call, config }
}

test('concurrent Main requests reserve a Ticket once and keep batch state private to its Main', async t => {
  const { call } = await openProject(t)
  const start = id => call({ action: 'start', id, spec: 'Approved Spec', tickets: [a] })
  const attempts = await Promise.allSettled([start('primary'), start('duplicate')])
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
  const rejection = attempts.find(result => result.status === 'rejected')
  assert.match(rejection.reason.message, /Ticket id alpha is already in use/)
  const claimed = JSON.parse(attempts.find(result => result.status === 'fulfilled').value).id
  await assert.rejects(call({ action: 'status', id: claimed }, 'other-chat'), /another Main Bot/)
  await assert.rejects(call({ action: 'status', id: claimed }, 'worker'), /Only a Main Bot/)
})

test('an offline batch preserves a pending integration until the original checkout returns', async t => {
  const { home, repo, git, call } = await openProject(t)
  const id = 'paused'
  await call({ action: 'status', id })
  const branch = 'engineering/spec-paused'
  const directory = join(home, 'engineering', '.specs', id)
  const path = join(directory, 'state.json')
  const commit = git('rev-parse', 'HEAD')
  git('branch', branch, commit)
  const pending = { id: 'alpha', attempt: 1, candidate: commit, commit }
  await mkdir(directory, { recursive: true })
  await writeFile(path, JSON.stringify({ id, owner: 'main', project: { repo }, base: { repo, commit }, branch,
    status: 'running', stage: 'integration', tickets: [a], integrated: {}, failures: {}, pending }))
  const moved = join(home, 'moved')
  await rename(repo, moved)
  gitAt(home, 'init', '-q')
  await mkdir(repo)
  assert.equal(await realpath(gitAt(repo, 'rev-parse', '--show-toplevel')), await realpath(home))
  const status = async () => JSON.parse(await call({ action: 'status', id }))
  const interrupted = await status()
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.delivery.unavailable, true)
  const read = async () => JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual((await read()).pending, pending)
  await rename(repo, join(home, 'offline'))
  await rename(moved, repo)
  await status()
  assert.equal((await read()).pending, undefined)
  assert.deepEqual((await read()).integrated.alpha, pending)
})

test('a recorded final rework verdict blocks the same integration commit across restart and resume', async t => {
  const { home, repo, git, call } = await openProject(t)
  const id = 'reviewed'
  const directory = join(home, 'engineering', '.specs', id)
  const path = join(directory, 'state.json')
  const commit = git('rev-parse', 'HEAD')
  const branch = 'engineering/spec-reviewed'
  git('branch', branch, commit)
  const review = { commit, sessions: { standards: 'old-reviewer' }, evidence: join(directory, 'review-attempt'),
    reviews: { standards: { verdict: 'rework', findings: ['project.mjs:1 needs an input guard.'] } } }
  await mkdir(directory, { recursive: true })
  const batch = {
    id, owner: 'main', project: { repo, worktrees: join(home, 'worktrees') }, base: { repo, commit }, branch,
    status: 'running', stage: 'review', tickets: [a], integrated: { alpha: { commit } }, failures: {}, review,
  }
  await writeFile(path, JSON.stringify(batch))

  const status = JSON.parse(await call({ action: 'status', id }))
  assert.equal(status.status, 'blocked')
  assert.match(status.error, /Rework the relevant Ticket/)
  assert.deepEqual(status.reviews, review.reviews)
  const resumed = JSON.parse(await call({ action: 'resume', id }))
  assert.equal(resumed.status, 'blocked')
  assert.equal(resumed.tip, commit)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).review, review)

  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'A different tip')
  const next = git('rev-parse', 'HEAD')
  git('branch', '-f', branch, next)
  await writeFile(path, JSON.stringify(batch))
  const changed = JSON.parse(await call({ action: 'status', id }))
  assert.equal(changed.status, 'interrupted')
  assert.equal(changed.tip, next)
})

const batchFiles = {
  'project.mjs': "export const code = 'OPS'\n",
  'number.mjs': 'export const number = 1\n',
}

async function openBatch(t, { onIntegrate = async () => {}, beforeReady = async () => {}, runSession, merger } = {}) {
  const candidates = new Map()
  const tickets = new Map()
  const reviews = []
  const started = []
  const settlement = Promise.withResolvers()
  const fixture = await openProject(t, {
    files: batchFiles,
    setup(rt) {
      let branch
      rt.deliver = async ({ text }) => settlement.resolve(JSON.parse(text.slice(text.lastIndexOf('\n') + 1)))
      return spec.installSpec(rt, {
        project: rt.config.engineering, root: join(rt.home, 'engineering'),
        ownerOf: agent => rt.chatOwners.get(agent.id), routeOf: () => ({ provider: 'mock', model: 'model' }),
        checkWrite() {}, admit: run => run(),
        find: id => tickets.get(id), readMember: (_batch, id) => tickets.get(id),
        archiveSessions: async () => {},
        onIntegrate: info => onIntegrate(branch, info),
        async beginMember(batch, { id }, base) {
          branch = batch.branch
          started.push(id)
          const fixtureAttempt = candidates.get(id)
          assert.ok(fixtureAttempt, `Missing fixture candidate for ${id}`)
          assert.equal(base.commit, fixtureAttempt.base.commit)
          const attempt = { ...fixtureAttempt, status: 'running' }
          tickets.set(id, { id, project: batch.project, base, attempts: [attempt] })
          const finished = beforeReady(id, batch.branch).then(() => { attempt.status = 'ready' })
          return { finished }
        },
        async runSession(options) {
          // The Merger's own task runs the combined verification on the integrated SHA.
          if (options.title.endsWith(' Merger')) {
            if (merger) return merger(options)
            await options.record(`${options.title}-session`)
            return { text: 'The combined checks pass.', verification: '$ npm test [status: ok]',
              commands: [{ command: 'npm test', status: 'ok', exitCode: 0 }] }
          }
          if (runSession) return runSession(options)
          await options.record(options.title)
          reviews.push({ title: options.title, prompt: options.prompt, role: options.role })
          return { text: '{"verdict":"pass","findings":[]}', verification: '' }
        },
      }).stop
    },
  })
  const base = await projectBase(fixture.config)
  async function candidate(id, file, content, verification = 'Verified locally') {
    const runId = 'fixture'
    const checkout = await openCheckout(fixture.config, base, `${id}-${runId}`)
    await checkout.write(file, content)
    const { commit } = await checkout.commit()
    candidates.set(id, { number: 1, runId, base, candidate: commit, verification })
    return commit
  }
  return { ...fixture, base: base.commit, candidate, reviews, started, settled: settlement.promise }
}

test('a batch merges onto an advanced integration branch tip and passes combined verification to dual review', { timeout: 90_000 }, async t => {
  let firstMerge
  let competing
  const fixture = await openBatch(t, {
    onIntegrate(branch, { commit }) {
      if (firstMerge) return
      firstMerge = commit
      fixture.git('update-ref', `refs/heads/${branch}`, competing, fixture.base)
    },
  })
  const { git, base, candidate, call, settled, reviews } = fixture
  const original = await candidate(a.id, 'project.mjs', "export const code = 'API'\n", '$ npm test\nok 1')
  competing = await candidate('competing', 'number.mjs', 'export const number = 2\n')
  await call({ action: 'start', id: 'concurrent-tip', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'delivered', result.error)
  // The Merger ran the combined verification on the integrated SHA it delivered.
  assert.equal(result.integration.session, 'concurrent-tip Merger-session')
  assert.equal(result.integration.commands, 1)
  assert.equal(result.integration.failed, 0)
  const delivered = result.commit
  assert.equal(result.integration.verificationCommit, delivered)
  assert.equal(git('show', '-s', '--format=%P', firstMerge), `${base} ${original}`)
  assert.equal(git('show', '-s', '--format=%P', delivered), `${competing} ${original}`)
  assert.equal(git('rev-parse', result.branch), delivered)
  assert.equal(reviews.length, 2)
  assert.ok(reviews.every(call => call.role === 'review' && call.prompt.includes(`\nCandidate ${delivered}`)))
  assert.ok(reviews.every(call => call.prompt.includes('$ npm test')))
  assert.equal(git('rev-parse', 'HEAD'), base)
})

test('in-flight batch checks are pending and a missing check is named only after settlement', async t => {
  const id = 'awaiting-combination'
  let during
  const { candidate, call, settled } = await openBatch(t, {
    async merger(options) {
      await options.record('merger')
      during = JSON.parse(await call({ action: 'status', id }))
      return { text: 'No command run.', verification: '', commands: [] }
    },
  })
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await call({ action: 'start', id, spec: 'Change the project code.', tickets: [a], review: false })
  const result = await settled
  assert.equal(during.status, 'running')
  assert.equal(during.delivery.state, 'pending')
  assert.equal(result.delivery.state, 'blocked')
  assert.deepEqual(result.delivery.missing, ['verification'])
})

test('a batch can keep its combined verification and omit independent final review', async t => {
  const { git, base, candidate, call, settled, reviews } = await openBatch(t)
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n", '$ npm test\nok 1')
  await call({ action: 'start', id: 'combined-checks', spec: 'Change the project code to API.', tickets: [a], review: false })
  const result = await settled
  assert.equal(result.status, 'delivered', result.error)
  assert.equal(result.reviewRequested, false)
  assert.equal(result.integration.verificationCommit, result.commit)
  assert.equal(result.integration.failed, 0)
  assert.deepEqual(result.reviews, {})
  assert.deepEqual(reviews, [])
  await assert.rejects(call({ action: 'merge', repo: result.repo, id: 'combined-checks' }), /explicit confirmation/)
  assert.equal(git('rev-parse', 'HEAD'), base)
  const merged = JSON.parse(await call({ action: 'merge', repo: result.repo, id: 'combined-checks', confirm: true, expectedCommit: result.commit }))
  assert.equal(merged.merge.merged, result.commit)
})

test('a batch keeps each review axis Skill body when one axis Session fails', async t => {
  const runSession = async ({ title, record, onSkill }) => {
    const axis = title.endsWith('standards Reviewer') ? 'standards' : 'spec'
    const session = `session-${axis}`
    await record(session)
    onSkill?.({ name: 'code-review', result: 'loaded', session })
    if (axis === 'standards') throw new Error('The standards reviewer Session failed.')
    return { text: '{"verdict":"pass","findings":[]}' }
  }
  const { home, candidate, call, settled } = await openBatch(t, { runSession })
  const commit = await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await call({ action: 'start', id: 'axis-skills', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'blocked')
  assert.match(result.error, /standards reviewer/)
  assert.deepEqual(result.reviews.spec, { verdict: 'pass', findings: [] })
  assert.equal(result.reviews.standards, undefined)
  assert.deepEqual(result.skills, [
    { role: 'standards', name: 'code-review', result: 'loaded', session: 'session-standards' },
    { role: 'spec', name: 'code-review', result: 'loaded', session: 'session-spec' },
  ])
  assert.deepEqual(result.sessions, { standards: 'session-standards', spec: 'session-spec' })
  assert.equal(result.commit, undefined)
  assert.ok(commit)
  const stored = JSON.parse(await readFile(join(home, 'engineering', '.specs', 'axis-skills', 'state.json'), 'utf8'))
  assert.deepEqual(stored.review.skills, result.skills)
  assert.deepEqual(stored.review.sessions, result.sessions)
})

test('a delivered batch records both review axis Skill bodies', async t => {
  const runSession = async ({ title, record, onSkill }) => {
    const axis = title.endsWith('standards Reviewer') ? 'standards' : 'spec'
    const session = `session-${axis}`
    await record(session)
    onSkill?.({ name: 'code-review', result: 'loaded', session })
    return { text: '{"verdict":"pass","findings":[]}' }
  }
  const { candidate, call, settled } = await openBatch(t, { runSession })
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await call({ action: 'start', id: 'axis-skills-pass', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'delivered', result.error)
  assert.deepEqual(result.skills, [
    { role: 'standards', name: 'code-review', result: 'loaded', session: 'session-standards' },
    { role: 'spec', name: 'code-review', result: 'loaded', session: 'session-spec' },
  ])
  assert.deepEqual(result.sessions, { standards: 'session-standards', spec: 'session-spec' })
})

test('a batch without a combined verification command is blocked before any review', async t => {
  const merger = async ({ record }) => {
    await record('merger-session')
    return { text: 'No project check was run.', verification: '', commands: [] }
  }
  const { home, candidate, call, settled, reviews } = await openBatch(t, { merger })
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await call({ action: 'start', id: 'no-combined-check', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'blocked')
  assert.match(result.error, /recorded no project verification command/)
  assert.equal(result.commit, undefined)
  assert.equal(result.integration.session, 'merger-session')
  assert.equal(result.integration.commands, 0)
  assert.equal(reviews.length, 0, 'no review axis reads a candidate without combined verification')
  const stored = JSON.parse(await readFile(join(home, 'engineering', '.specs', 'no-combined-check', 'state.json'), 'utf8'))
  assert.equal(stored.integration.commands, 0)
  assert.equal(stored.stage, 'integration')
})

test('failed combined verification leaves a specific batch candidate available for explicit acceptance', async t => {
  const merger = async ({ record }) => {
    await record('merger-session')
    return { text: 'One check failed.', verification: '$ npm test [status: failed]',
      commands: [{ command: 'npm test', status: 'failed', exitCode: 1 }] }
  }
  const { home, candidate, call, settled, reviews } = await openBatch(t, { merger })
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await call({ action: 'start', id: 'failed-combined-check', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'blocked')
  assert.match(result.error, /did not pass the project verification: 1 of 1/)
  assert.equal(result.candidate, result.integration.commit)
  assert.equal(result.commit, undefined)
  assert.equal(result.integration.commands, 1)
  assert.equal(result.integration.failed, 1)
  assert.equal(reviews.length, 0)
  const stored = JSON.parse(await readFile(join(home, 'engineering', '.specs', 'failed-combined-check', 'state.json'), 'utf8'))
  const evidence = await readFile(join(stored.review.evidence, 'integrated-verification.md'), 'utf8')
  assert.match(evidence, /\$ npm test \[status: failed\]/)
  await assert.rejects(call({ action: 'merge', repo: result.repo, id: 'failed-combined-check', confirm: true, expectedCommit: result.candidate }), /delivered Spec/)
  await assert.rejects(call({ action: 'merge', repo: result.repo, id: 'failed-combined-check', acceptEvidenceFor: result.candidate }), /explicit confirmation/)
  const merged = JSON.parse(await call({
    action: 'merge', repo: result.repo, id: 'failed-combined-check', confirm: true, expectedCommit: result.candidate, acceptEvidenceFor: result.candidate,
  }))
  assert.equal(merged.commit, result.candidate)
  assert.equal(merged.integration.failed, 1)
  assert.equal(merged.merge.acceptedEvidence.candidate, result.candidate)
  assert.deepEqual(merged.merge.acceptedEvidence.missing, ['verification', 'standards', 'spec'])
})

test('a batch integrates an independent Ticket after another Ticket hits a merge conflict', { timeout: 90_000 }, async t => {
  const release = Promise.withResolvers()
  let conflicting
  let competing
  let baseCommit
  let advanced
  const { base, git, candidate, call, settled, started } = await openBatch(t, {
    onIntegrate: (branch, { id }) => {
      if (id !== a.id || advanced) return
      advanced = true
      git('update-ref', `refs/heads/${branch}`, competing, baseCommit)
    },
    beforeReady: id => id === b.id ? release.promise : Promise.resolve(),
  })
  baseCommit = base
  conflicting = await candidate(a.id, 'project.mjs', "export const code = 'BAD'\n")
  const independent = await candidate(b.id, 'number.mjs', 'export const number = 2\n')
  competing = await candidate('competing-a', 'project.mjs', "export const code = 'MAIN'\n")
  const id = 'independent-after-conflict'
  try {
    await call({ action: 'start', id, spec: 'Verify project codes and issue numbers independently.',
      tickets: [a, b, { ...c, blockedBy: [a.id] }] })
    let running
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await delay(20)) {
      running = JSON.parse(await call({ action: 'status', id }))
      if (running.status !== 'running' || running.tickets.find(ticket => ticket.id === a.id).status === 'blocked') break
    }
    assert.equal(running?.status, 'running')
    assert.deepEqual(running.tickets.map(ticket => [ticket.id, ticket.status]),
      [[a.id, 'blocked'], [b.id, 'running'], [c.id, 'waiting']])
    assert.match(running.tickets[0].error, /CONFLICT/)
  } finally {
    release.resolve()
  }

  const result = await settled
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.tickets.map(ticket => [ticket.id, ticket.status]),
    [[a.id, 'blocked'], [b.id, 'integrated'], [c.id, 'waiting']])
  assert.deepEqual(result.tickets.at(-1).waitingFor, [a.id])
  assert.equal(result.tickets.at(-1).attempt, undefined)
  assert.deepEqual(started, [a.id, b.id])
  assert.equal(git('show', '-s', '--format=%P', result.tip), `${competing} ${independent}`)
  assert.notEqual(conflicting, competing)
})

test('the first ready batch status can be approved without a second wait for cleanup', async t => {
  const { base, git, call, candidate, settled } = await openBatch(t)
  await candidate(a.id, 'project.mjs', "export const code = 'API'\n")
  await candidate(b.id, 'number.mjs', 'export const number = 2\n')
  const id = 'immediate'
  let viewed = JSON.parse(await call({ action: 'start', id, spec: 'Update code and number.', tickets: [a, b] }))
  while (viewed.status === 'running') {
    await delay(10)
    viewed = JSON.parse(await call({ action: 'status', id }))
  }
  assert.equal(viewed.delivery?.state, 'ready', viewed.error)
  const merged = JSON.parse(await call({ action: 'merge', id, repo: viewed.repo, confirm: true, expectedCommit: viewed.commit }))
  assert.equal(merged.merge.merged, viewed.commit)
  assert.equal(git('show', '-s', '--format=%P', 'HEAD'), base + ' ' + viewed.commit)
  assert.equal((await settled).commit, viewed.commit)
})

test('delivered batch merges onto target branch only after explicit confirmation', async t => {
  const { base, git, candidate, call, settled } = await openBatch(t)
  const targetBranch = git('symbolic-ref', '--short', 'HEAD')
  const commitA = await candidate(a.id, 'project.mjs', "export const code = 'MERGED'\n")
  await call({ action: 'start', id: 'merge-batch', spec: 'Update project code.', tickets: [a] })
  const delivered = await settled
  assert.equal(delivered.status, 'delivered')
  assert.equal(git('rev-parse', 'HEAD'), base)

  await assert.rejects(call({ action: 'merge', repo: delivered.repo, id: 'merge-batch' }), /explicit confirmation/i)
  await assert.rejects(call({ action: 'merge', repo: delivered.repo, id: 'merge-batch', confirm: true, expectedCommit: delivered.commit }, 'worker'), /Main Bot/)

  for (const approval of [{}, { expectedCommit: base }]) {
    await assert.rejects(call({ action: 'merge', repo: delivered.repo, id: 'merge-batch', confirm: true, ...approval }), /candidate.*SHA/i)
    assert.equal(git('rev-parse', 'HEAD'), base)
  }
  git('switch', '-qc', 'maintenance')
  await assert.rejects(call({ action: 'merge', repo: delivered.repo, id: 'merge-batch', confirm: true, expectedCommit: delivered.commit }), /expected/)
  assert.equal(git('rev-parse', 'HEAD'), base)
  git('switch', '-q', targetBranch)

  const merged = JSON.parse(await call({ action: 'merge', repo: delivered.repo, id: 'merge-batch', confirm: true, expectedCommit: delivered.commit }))
  assert.equal(merged.merge.branch, targetBranch)
  assert.equal(merged.merge.merged, delivered.commit)
  assert.equal(git('show', '-s', '--format=%P', merged.merge.mergeCommit), `${base} ${delivered.commit}`)
  assert.match(git('show', `${merged.merge.mergeCommit}:project.mjs`), /MERGED/)
  assert.notEqual(commitA, merged.merge.mergeCommit)

  const idempotent = JSON.parse(await call({ action: 'merge', repo: delivered.repo, id: 'merge-batch', confirm: true, expectedCommit: delivered.commit }))
  assert.equal(idempotent.merge.mergeCommit, merged.merge.mergeCommit)
})
