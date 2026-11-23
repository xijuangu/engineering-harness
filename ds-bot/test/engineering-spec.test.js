import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import * as spec from '../src/host/engineering-spec.js'
import { install } from '../src/host/engineering.js'
import { openCheckout, projectBase } from '../src/host/engineering-worktree.js'

const project = { sourceFiles: ['project.mjs', 'number.mjs'], testFiles: ['project.test.mjs', 'number.test.mjs'] }
const a = { id: 'alpha', ticket: 'Project code', blockedBy: [], sourceFiles: ['project.mjs'], testFiles: ['project.test.mjs'] }
const b = { id: 'beta', ticket: 'Issue number', blockedBy: [] }
const c = { id: 'combined', ticket: 'Combine the parser', blockedBy: ['alpha', 'beta'] }
const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()

test('approved batch Tickets keep an acyclic graph and the project file scope', () => {
  const tickets = spec.approvedTickets([c, a, { ...b, review: true }], project)
  assert.deepEqual(tickets.map(ticket => [ticket.id, ticket.blockedBy]), [
    ['combined', ['alpha', 'beta']], ['alpha', []], ['beta', []],
  ])
  assert.deepEqual(tickets[1].sourceFiles, ['project.mjs'])
  assert.deepEqual(tickets[2].testFiles, project.testFiles)
  assert.equal(tickets[2].review, true)
  assert.throws(() => spec.approvedTickets([a, a], project), /duplicate/i)
  assert.throws(() => spec.approvedTickets([a, c], project), /unknown dependency/i)
  assert.throws(() => spec.approvedTickets([{ ...a, blockedBy: ['beta'] }, { ...b, blockedBy: ['alpha'] }], project), /cycle/i)
  assert.throws(() => spec.approvedTickets([{ ...a, sourceFiles: ['unapproved.mjs'] }], project), /configured sourceFiles/)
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
  const repo = join(home, 'project')
  const tools = new Map()
  let dispose
  t.after(async () => {
    await dispose?.()
    await rm(home, { recursive: true, force: true })
  })
  await mkdir(repo)
  await writeFile(join(repo, 'CODING_STANDARDS.md'), 'Keep output verifiable.\n')
  await Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(repo, name), contents)))
  const git = (...args) => gitAt(repo, ...args)
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  const config = { ...project, repo, worktrees: join(home, 'worktrees') }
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
    id, owner: 'main', project: { ...project, repo }, base: { repo, commit }, branch,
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
  'project.test.mjs': `import assert from 'node:assert/strict'
import test from 'node:test'
import { code } from './project.mjs'

test('exposes a project code', () => assert.ok(code.length > 0))
`,
  'number.test.mjs': `import assert from 'node:assert/strict'
import test from 'node:test'
import { code } from './project.mjs'
import { number } from './number.mjs'

test('uses a single uppercase code with a positive issue number', () => {
  assert.match(code, /^[A-Z]+$/)
  assert.ok(Number.isSafeInteger(number) && number > 0)
})
`,
}

function runFixtureTest(argv, cwd, env) {
  // Start an ordinary Node process so the nested test emits TAP into the batch.
  const run = spawnSync(argv[0], argv.slice(1), {
    cwd, env: { ...process.env, ...env, NODE_TEST_CONTEXT: undefined }, encoding: 'utf8', timeout: 10_000,
  })
  assert.ifError(run.error)
  assert.ok(Number.isInteger(run.status), 'The fixture test process must exit normally')
  assert.match(run.stdout, /^TAP version 13/)
  return run
}

async function openBatch(t, { afterTest = () => {}, beforeReady = async () => {} } = {}) {
  const candidates = new Map()
  const tickets = new Map()
  const tests = []
  const reviews = []
  const started = []
  const settlement = Promise.withResolvers()
  const fixture = await openProject(t, {
    files: batchFiles,
    setup(rt) {
      let branch
      rt.deliver = async ({ text }) => settlement.resolve(JSON.parse(text.slice(text.lastIndexOf('\n') + 1)))
      const sandbox = { confine: async argv => ({ argv, enforcement: 'full' }) }
      const subprocess = {
        spawn({ argv, cwd, env }) {
          const run = runFixtureTest(argv, cwd, env)
          const testRun = { commit: gitAt(cwd, 'rev-parse', 'HEAD'), file: argv.at(-1), exitCode: run.status,
            assertionFailed: /\bERR_ASSERTION\b/.test(run.stdout),
          }
          tests.push(testRun)
          afterTest(branch, testRun)
          return {
            done: Promise.resolve({ exitCode: run.status }), terminate() {}, waitForExit: async () => true,
            collected: {
              stdout: { readFrom: () => ({ text: run.stdout }) },
              stderr: { readFrom: () => ({ text: run.stderr }) },
            },
          }
        },
      }
      rt.ctx.get = service => ({ sandbox, subprocess })[service]
      return spec.installSpec(rt, {
        project: rt.config.engineering, root: join(rt.home, 'engineering'),
        ownerOf: agent => rt.chatOwners.get(agent.id), routeOf: () => ({ provider: 'mock', model: 'model' }),
        checkWrite() {}, admit: run => run(),
        find: id => tickets.get(id), readMember: (_batch, id) => tickets.get(id),
        archiveSessions: async () => {},
        async beginMember(batch, { id }, base) {
          branch = batch.branch
          started.push(id)
          const fixtureAttempt = candidates.get(id)
          assert.ok(fixtureAttempt, `Missing fixture candidate for ${id}`)
          assert.equal(base.commit, fixtureAttempt.base.commit)
          const attempt = { ...fixtureAttempt, status: 'running' }
          tickets.set(id, { id, project: batch.project, base, attempts: [attempt] })
          const finished = beforeReady(id).then(() => { attempt.status = 'ready' })
          return { finished }
        },
        async runSession({ title, prompt, record }) {
          await record(title)
          reviews.push(prompt)
          return '{"verdict":"pass","findings":[]}'
        },
      }).stop
    },
  })
  const base = await projectBase(fixture.config)
  async function candidate(id, module, value) {
    const runId = 'fixture'
    const checkout = await openCheckout(fixture.config, base, `${id}-${runId}`)
    const name = module === 'project' ? 'code' : 'number'
    const testFile = `${module}.test.mjs`
    const expected = JSON.stringify(value)
    const tests = await checkout.read(testFile)
    await checkout.write(`${module}.mjs`, `export const ${name} = ${expected}\n`)
    await checkout.write(testFile, `${tests}\ntest('verifies the candidate value', () => assert.equal(${name}, ${expected}))\n`)
    const leaf = runFixtureTest([process.execPath, '--test', '--test-reporter=tap', testFile], checkout.path)
    assert.equal(leaf.status, 0, leaf.stdout)
    const { commit } = await checkout.commit()
    candidates.set(id, { number: 1, runId, base, candidate: commit, checks: { baseline: 0, red: 1, green: 0 } })
    return commit
  }
  return { ...fixture, base: base.commit, candidate, tests, reviews, started, settled: settlement.promise }
}

test('a batch retests a fresh merge after another Git operation advances its integration branch', { timeout: 20_000 }, async t => {
  let firstMerge
  let competing
  const fixture = await openBatch(t, {
    afterTest(branch, run) {
      if (firstMerge || run.file !== './number.test.mjs') return
      assert.equal(run.exitCode, 0)
      firstMerge = run.commit
      fixture.git('update-ref', `refs/heads/${branch}`, competing, fixture.base)
    },
  })
  const { git, base, candidate, call, settled, tests, reviews } = fixture
  const original = await candidate(a.id, 'project', 'API')
  competing = await candidate('competing', 'number', 2)
  await call({ action: 'start', id: 'concurrent-tip', spec: 'Change the project code to API.', tickets: [a] })
  const result = await settled
  assert.equal(result.status, 'delivered', result.error)
  const delivered = result.commit
  assert.equal(git('show', '-s', '--format=%P', firstMerge), `${base} ${original}`)
  assert.equal(git('show', '-s', '--format=%P', delivered), `${competing} ${original}`)
  assert.equal(git('rev-parse', result.branch), delivered)
  assert.deepEqual(tests.map(({ commit, file, exitCode }) => [commit, file, exitCode]),
    [firstMerge, delivered, delivered].flatMap(commit => project.testFiles.map(file => [commit, `./${file}`, 0])))
  assert.equal(reviews.length, 2)
  assert.ok(reviews.every(prompt => prompt.includes(`\nCandidate ${delivered}`)))
  assert.equal(git('rev-parse', 'HEAD'), base)
})

test('a batch integrates an independent Ticket after a different Ticket fails its combined tests', { timeout: 20_000 }, async t => {
  const release = Promise.withResolvers()
  const { base, git, candidate, call, settled, started, tests } = await openBatch(t, {
    beforeReady: id => id === b.id ? release.promise : Promise.resolve(),
  })
  const rejected = await candidate(a.id, 'project', 'bad code')
  const independent = await candidate(b.id, 'number', 2)
  const id = 'independent-after-failure'
  try {
    await call({ action: 'start', id, spec: 'Verify project codes and issue numbers independently.',
      tickets: [a, b, { ...c, blockedBy: [a.id] }] })
    let running
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await delay(20)) {
      running = JSON.parse(await call({ action: 'status', id }))
      if (running.status !== 'running' || running.tickets.find(ticket => ticket.id === a.id).status === 'blocked') break
    }
    assert.equal(running?.status, 'running')
    assert.equal(running.tip, base)
    assert.deepEqual(running.tickets.map(ticket => [ticket.id, ticket.status]),
      [[a.id, 'blocked'], [b.id, 'running'], [c.id, 'waiting']])
    assert.match(running.tickets[0].error, /Integration tests failed for Ticket alpha/)
    assert.ok(tests.some(run => run.file === './number.test.mjs' && run.exitCode === 1 && run.assertionFailed))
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
  assert.equal(git('rev-parse', result.branch), result.tip)
  assert.equal(git('show', '-s', '--format=%P', result.tip), `${base} ${independent}`)
  assert.equal(git('show', '-s', '--format=%P', tests[0].commit), `${base} ${rejected}`)
  assert.deepEqual(tests.filter(run => run.commit === result.tip).map(run => [run.file, run.exitCode]),
    project.testFiles.map(file => [`./${file}`, 0]))
})
