import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openCheckout, projectBase, runNodeTests } from '../src/host/engineering-worktree.js'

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
