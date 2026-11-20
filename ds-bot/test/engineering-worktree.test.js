import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openCheckout, projectBase } from '../src/host/engineering-worktree.js'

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
