import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as worktree from '../src/host/engineering-worktree.js'

const { openCheckout, projectBase, runNodeTests } = worktree

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

async function project(t) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-ticket-git-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repo = join(home, 'project')
  await mkdir(repo)
  await writeFile(join(repo, 'index.mjs'), 'export const value = 1\n')
  await writeFile(join(repo, 'index.test.mjs'), '// original test\n')
  await writeFile(join(repo, 'CODING_STANDARDS.md'), 'Use const for fixed values.\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Initial fixture')
  const config = { repo, worktrees: join(home, 'worktrees'), sourceFiles: ['index.mjs'], testFiles: ['index.test.mjs'] }
  const base = await projectBase(config)
  return { config, base, home }
}

test('a ticket creates a new Git candidate from its pinned base', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'demo-1')
  assert.equal(await checkout.read('index.mjs'), 'export const value = 1\n')
  assert.equal(base.standards, 'Use const for fixed values.\n')
  await assert.rejects(checkout.write('CODING_STANDARDS.md', 'changed'), /outside the ticket/)
  await checkout.write('index.test.mjs', '// unit test uses value 2\n')
  await assert.rejects(checkout.commit(), /source and test changes/)
  await checkout.write('index.mjs', 'export const value = 2\n')
  const candidate = await checkout.commit()
  assert.equal(git(config.repo, 'rev-parse', 'HEAD'), base.commit)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD^'), base.commit)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), candidate.commit)
  assert.equal(git(checkout.path, 'status', '--porcelain'), '')
  assert.match(candidate.diff, /\+export const value = 2/)
  assert.equal(await readFile(join(config.repo, 'index.mjs'), 'utf8'), 'export const value = 1\n')
  await checkout.verifyCandidate(candidate.commit)
  await checkout.write('index.mjs', 'export const value = 3\n')
  await assert.rejects(checkout.verifyCandidate(candidate.commit), /clean candidate/)
})

test('an integration prepares and checks an exact merge before publishing by expected SHA', async t => {
  const { config, base, home } = await project(t)
  const branch = 'engineering/spec-demo'
  const checkout = await openCheckout(config, base, 'first')
  await checkout.write('index.mjs', 'export const value = 2\n')
  await checkout.write('index.test.mjs', '// changed test\n')
  const candidate = (await checkout.commit()).commit
  await worktree.createIntegration(base.repo, branch, base.commit)
  const prepare = inspect => worktree.inspectIntegration(config, base, { tip: base.commit, candidate }, inspect)
  await assert.rejects(prepare(async ({ path, commit }) => {
    assert.equal(git(path, 'rev-parse', 'HEAD'), commit)
    assert.equal(await readFile(join(path, 'index.mjs'), 'utf8'), 'export const value = 2\n')
    throw new Error('Fixture integration test failed')
  }), /Fixture integration test failed/)
  assert.equal(await worktree.integrationTip(base.repo, branch), base.commit)
  const merged = await prepare(({ commit }) => commit)
  assert.equal(git(base.repo, 'show', '-s', '--format=%P', merged), `${base.commit} ${candidate}`)
  assert.equal(await worktree.isAncestor(base.repo, candidate, merged), true)
  const reader = join(home, 'reader')
  git(base.repo, 'worktree', 'add', '--quiet', reader, branch)
  await assert.rejects(worktree.advanceIntegration(base.repo, branch, base.commit, merged), /checked out/)
  assert.equal(git(reader, 'rev-parse', 'HEAD'), base.commit)
  git(base.repo, 'worktree', 'remove', reader)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, merged), true)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, merged), false)
  const alias = 'engineering/spec-alias'
  git(base.repo, 'symbolic-ref', `refs/heads/${alias}`, git(base.repo, 'symbolic-ref', 'HEAD'))
  await assert.rejects(worktree.advanceIntegration(base.repo, alias, base.commit, merged), /symbolic/)
  assert.equal(git(base.repo, 'rev-parse', 'HEAD'), base.commit)
  assert.equal(await worktree.integrationTip(base.repo, branch), merged)
  assert.equal(git(base.repo, 'rev-parse', 'HEAD'), base.commit)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
  assert.doesNotMatch(git(base.repo, 'worktree', 'list', '--porcelain'), /integration-/)
  await worktree.removeTicketCheckout(config, base, 'first', candidate)
  assert.doesNotMatch(git(base.repo, 'worktree', 'list', '--porcelain'), /worktrees\/first/)
})

test('an integration rejects a tip containing files outside the approved project scope', async t => {
  const { config, base } = await project(t)
  await writeFile(join(base.repo, 'outside.mjs'), 'export const extra = true\n')
  git(base.repo, 'add', 'outside.mjs')
  git(base.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Add another file')
  const tip = git(base.repo, 'rev-parse', 'HEAD')
  await assert.rejects(worktree.inspectIntegration(config, base, { tip }, () => tip), /outside\.mjs.*outside/)
  assert.equal(git(base.repo, 'rev-parse', 'HEAD'), tip)
})

test('an integration conflict leaves the original branch and worktrees intact', async t => {
  const { config, base } = await project(t)
  const branch = 'engineering/spec-conflict'
  const candidates = []
  for (const value of [2, 3]) {
    const checkout = await openCheckout(config, base, `change-${value}`)
    await checkout.write('index.mjs', `export const value = ${value}\n`)
    await checkout.write('index.test.mjs', `// test for ${value}\n`)
    candidates.push((await checkout.commit()).commit)
  }
  await worktree.createIntegration(base.repo, branch, base.commit)
  const first = await worktree.inspectIntegration(config, base, { tip: base.commit, candidate: candidates[0] }, ({ commit }) => commit)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, first), true)
  await assert.rejects(worktree.inspectIntegration(config, base, { tip: first, candidate: candidates[1] }, assert.fail), /CONFLICT/)
  assert.equal(await worktree.integrationTip(base.repo, branch), first)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
  assert.doesNotMatch(git(base.repo, 'worktree', 'list', '--porcelain'), /integration-/)
})

test('a ticket refuses symlinks and unapproved changes before a commit', async t => {
  const { config, base, home } = await project(t)
  const checkout = await openCheckout(config, base, 'demo-1')
  const outside = join(home, 'outside.mjs')
  await writeFile(outside, 'outside')
  await rm(join(checkout.path, 'index.mjs'))
  await symlink(outside, join(checkout.path, 'index.mjs'))
  await assert.rejects(checkout.read('index.mjs'), /regular file/)
  await assert.rejects(checkout.write('index.mjs', 'modified'), /regular file/)
  assert.equal(await readFile(outside, 'utf8'), 'outside')
  await writeFile(join(checkout.path, 'unexpected.mjs'), 'throw new Error()\n')
  await assert.rejects(checkout.commit(), /unexpected\.mjs/)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), base.commit)
})

test('a Ticket requires pinned coding standards in a regular Git file', async t => {
  const { config, base } = await project(t)
  const standards = join(config.repo, 'CODING_STANDARDS.md')
  await rm(standards)
  await symlink('index.mjs', standards)
  git(config.repo, 'add', 'CODING_STANDARDS.md')
  git(config.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Use a linked file')
  await assert.rejects(projectBase(config), /CODING_STANDARDS\.md must be a regular/)
  const savedBase = { ...base, commit: git(config.repo, 'rev-parse', 'HEAD'), standards: 'index.mjs' }
  await assert.rejects(openCheckout(config, savedBase, 'saved-ticket'), /CODING_STANDARDS\.md must be a regular/)
})

test('test evidence distinguishes executed cases from empty or fully skipped runs', async () => {
  const run = (stdout, exitCode) => testReports({ 'index.test.mjs': { stdout, exitCode } })
  const summary = (tests, pass, fail, skipped) => `\n1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n# duration_ms 1.5\n`
  assert.equal((await run(`TAP version 13${summary(0, 0, 0, 0)}`, 0)).passed, false)
  const loaded = `TAP version 13\n# Subtest: index.test.mjs\nok 1 - index.test.mjs${summary(1, 1, 0, 0)}`
  assert.equal((await run(loaded, 0)).passed, false)
  assert.equal((await run(`TAP version 13\nok 1 - demo # SKIP${summary(1, 0, 0, 1)}`, 0)).passed, false)
  const green = await run(`TAP version 13\nok 1 - demo${summary(1, 1, 0, 0)}`, 0)
  assert.equal(green.passed, true)
  assert.equal(green.executed, 1)
  const red = await run(`TAP version 13\nnot ok 1 - demo\n  ---\n  code: 'ERR_ASSERTION'\n  ...${summary(1, 0, 1, 0)}`, 1)
  assert.equal(red.assertionFailed, true)
  assert.equal(red.executed, 1)
  assert.equal((await run("not ok 1 - demo\n  code: 'ERR_ASSERTION'\n", 1)).assertionFailed, false)
})

test('the runner invokes each configured test file and requires every file to pass green', async () => {
  const footer = (pass, fail) => `\n1..1\n# tests 1\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.5\n`
  const result = await testReports({
    'first.test.mjs': { exitCode: 0, stdout: `TAP version 13\nok 1 - first${footer(1, 0)}` },
    'second.test.mjs': { exitCode: 1, stdout: `TAP version 13\nnot ok 1 - second\n  code: ERR_ASSERTION${footer(0, 1)}` },
  })
  assert.equal(result.executed, 2)
  assert.equal(result.exitCode, 1)
  assert.equal(result.passed, false)
  assert.equal(result.assertionFailed, true)
})

function testReports(files) {
  const output = text => ({ readFrom: () => ({ text, lossy: false }) })
  const services = {
    sandbox: { async confine(argv) { return { argv, enforcement: 'full' } } },
    subprocess: { spawn({ argv }) {
      const [file, ...extra] = argv.slice(argv.indexOf('--test-reporter=tap') + 1)
      assert.deepEqual(extra, [])
      const { stdout, exitCode } = files[file.slice(2)]
      return { done: Promise.resolve({ exitCode }), terminate() {}, async waitForExit() { return true },
        collected: { stdout: output(stdout), stderr: output('') } }
    } },
  }
  return runNodeTests({ get: name => services[name] }, '/ticket', Object.keys(files), new AbortController().signal)
}
