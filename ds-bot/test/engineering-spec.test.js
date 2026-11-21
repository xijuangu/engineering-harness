import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as spec from '../src/host/engineering-spec.js'
import { install } from '../src/host/engineering.js'

const project = { sourceFiles: ['project.mjs', 'number.mjs'], testFiles: ['project.test.mjs', 'number.test.mjs'] }
const a = { id: 'alpha', ticket: 'Project code', blockedBy: [], sourceFiles: ['project.mjs'], testFiles: ['project.test.mjs'] }
const b = { id: 'beta', ticket: 'Issue number', blockedBy: [] }
const c = { id: 'combined', ticket: 'Combine the parser', blockedBy: ['alpha', 'beta'] }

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

async function openProject(t) {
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
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  install({
    home, config: { engineering: { ...project, repo, worktrees: join(home, 'worktrees') } },
    chatOwners: new Map([['main-chat', 'main'], ['other-chat', 'other']]), isMain: id => ['main', 'other'].includes(id),
    load: async () => {}, refresh: async () => {}, readOnly: () => undefined, ownsHomeLock: () => true,
    warn() {}, deliver: async () => {},
    ctx: {
      tools: { register(definition) { tools.set(definition.name, definition) }, guard() {} },
      on() {},
      effect(callback) { dispose = callback() ?? dispose },
      workspaceRegistry: { archiveSession: async () => {} },
    },
  })
  const call = (args, id = 'main-chat') => tools.get('engineering_spec').execute(args, {
    signal: new AbortController().signal, agent: { id, session: { requestHeader: () => ({ config: { provider: 'mock', model: 'model' } }) } },
  })
  return { home, repo, git, call }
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
