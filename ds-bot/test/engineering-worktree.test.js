import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as worktree from '../src/host/engineering-worktree.js'

const { openCheckout, projectBase, mergeDelivered } = worktree

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

async function project(t, files = { 'index.mjs': 'export const value = 1\n', 'CODING_STANDARDS.md': 'Use const for fixed values.\n' }) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-ticket-git-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repo = join(home, 'project')
  await mkdir(repo)
  for (const [name, content] of Object.entries(files)) {
    const target = join(repo, name)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  git(repo, 'init', '-q')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Initial fixture')
  const config = { repo, worktrees: join(home, 'worktrees') }
  const base = await projectBase(config)
  return { config, base, home }
}

test('a ticket creates a new Git candidate for any regular files including new docs and deletes without an allowlist', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'demo-1')
  assert.equal(await checkout.read('index.mjs'), 'export const value = 1\n')
  assert.match(base.standards, /Use const for fixed values/)

  // Allow creating new docs, nested source files, and editing existing files without source+test coupling
  await checkout.write('docs/guide.md', '# Guide\n\nUpdated docs.\n')
  const docCandidate = await checkout.commit()
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD^'), base.commit)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), docCandidate.commit)
  assert.equal(git(checkout.path, 'status', '--porcelain'), '')
  assert.match(docCandidate.diff, /\+Updated docs\./)
  assert.equal(git(config.repo, 'rev-parse', 'HEAD'), base.commit)
  await checkout.verifyCandidate(docCandidate.commit)

  // Dirty worktree fails verifyCandidate
  await checkout.write('index.mjs', 'export const value = 3\n')
  await assert.rejects(checkout.verifyCandidate(docCandidate.commit), /clean candidate/)
})

test('a ticket accepts commits already made inside the worktree and rejects empty or rewritten history', async t => {
  const { config, base } = await project(t)
  const emptyCheckout = await openCheckout(config, base, 'demo-empty')
  await assert.rejects(emptyCheckout.commit(), /at least one.*change/i)

  const committedCheckout = await openCheckout(config, base, 'demo-self-commit')
  await writeFile(join(committedCheckout.path, 'README.md'), '# Project\n')
  git(committedCheckout.path, 'add', 'README.md')
  git(committedCheckout.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Add README')
  const result = await committedCheckout.commit()
  assert.equal(result.commit, git(committedCheckout.path, 'rev-parse', 'HEAD'))
  assert.match(result.diff, /\+# Project/)
  await committedCheckout.verifyCandidate(result.commit)

  // Rewriting away from base is rejected
  const rewritten = await openCheckout(config, base, 'demo-rewrite')
  git(rewritten.path, 'checkout', '--orphan', 'engineering/orphan')
  await writeFile(join(rewritten.path, 'orphan.txt'), 'x\n')
  git(rewritten.path, 'add', 'orphan.txt')
  git(rewritten.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Orphan')
  await assert.rejects(rewritten.commit(), /pinned base/)
})

test('a ticket refuses symlinks, .git edits, path traversal, and symlinked commits', async t => {
  const { config, base, home } = await project(t)
  const checkout = await openCheckout(config, base, 'demo-sec')
  const outside = join(home, 'outside.mjs')
  await writeFile(outside, 'outside')

  await assert.rejects(checkout.write('../escape.txt', 'x'), /safe relative/)
  await assert.rejects(checkout.write('.git/config', 'x'), /safe relative/)

  await rm(join(checkout.path, 'index.mjs'))
  await symlink(outside, join(checkout.path, 'index.mjs'))
  await assert.rejects(checkout.read('index.mjs'), /regular file/)
  await assert.rejects(checkout.write('index.mjs', 'modified'), /regular file/)
  assert.equal(await readFile(outside, 'utf8'), 'outside')

  // Untracked symlink inside worktree fails commit
  await checkout.write('normal.mjs', 'export const value = 2\n')
  await symlink(outside, join(checkout.path, 'sneaky-link.txt'))
  await assert.rejects(checkout.commit(), /regular file/)

  // Even if committed directly in worktree via git, symlink blobs are rejected
  git(checkout.path, 'add', 'sneaky-link.txt')
  git(checkout.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Commit symlink')
  await assert.rejects(checkout.commit(), /regular/)
})

// Git hides this file on Windows. Opening with the create flag would fail before the guard runs.
async function changeMarker(file) {
  const handle = await open(file, 'r+')
  try {
    const { size } = await handle.stat()
    await handle.write('\n', size)
    return size
  } finally { await handle.close() }
}

test('a retained worktree must keep its marker, branch, and registered path', async t => {
  const { config, base, home } = await project(t)
  const checkout = await openCheckout(config, base, 'retained-1')
  await checkout.write('docs/kept.md', '# Kept\n')
  const reopened = await worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: checkout.branch })
  assert.deepEqual(await reopened.changes(), ['docs/kept.md'])
  assert.equal(reopened.name, 'retained-1')

  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: 'engineering/other' }),
    /is on engineering\/retained-1/)
  const markerFile = join(checkout.path, '.git')
  const originalSize = await changeMarker(markerFile)
  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: checkout.branch }),
    /marker/)
  await truncate(markerFile, originalSize)

  const moved = join(await realpath(home), 'moved-retained-1')
  await execFileSync('git', ['-C', config.repo, 'worktree', 'move', checkout.path, moved])
  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: moved, branch: checkout.branch }),
    /outside the configured worktrees root/)
})

test('a manual candidate must belong to the project, descend from the base, and name a source', async t => {
  const { config, base } = await project(t)
  const target = git(config.repo, 'symbolic-ref', '--short', 'HEAD')
  git(config.repo, 'switch', '-qc', 'manual-finish')
  await writeFile(join(config.repo, 'manual.mjs'), 'export const manual = true\n')
  git(config.repo, 'add', 'manual.mjs')
  git(config.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Manual finish')
  const commit = git(config.repo, 'rev-parse', 'HEAD')

  await assert.rejects(worktree.manualCandidate(config.repo, base.commit, commit, { branch: 'missing-branch' }),
    /does not exist/)
  const byBranch = await worktree.manualCandidate(config.repo, base.commit, commit, { branch: 'manual-finish' })
  assert.equal(byBranch.commit, commit)
  assert.equal(byBranch.branchTip, commit)
  assert.deepEqual(byBranch.branches, ['manual-finish'])
  assert.match(byBranch.diff, /manual\.mjs/)
  const byWorktree = await worktree.manualCandidate(config.repo, base.commit, commit, { worktree: config.repo })
  assert.equal(byWorktree.worktree, await realpath(config.repo))

  const adopted = await worktree.openAdoptedCheckout(config, base, 'adopted-manual', commit)
  await adopted.verifyUnchanged()
  await writeFile(join(adopted.path, 'manual.mjs'), 'export const manual = false\n')
  await assert.rejects(adopted.verifyUnchanged(), /changed tracked files/)
  await writeFile(join(adopted.path, 'manual.mjs'), 'export const manual = true\n')
  await adopted.verifyUnchanged()
  git(config.repo, 'switch', '-q', target)
})

test('a ticket refuses a changed Git worktree marker before staging', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'worktree-marker')
  const file = join(checkout.path, '.git')
  await checkout.write('docs/notes.md', '# Notes\n')
  await changeMarker(file)
  await assert.rejects(checkout.commit(), /Git worktree marker changed/)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), base.commit)
  assert.equal(git(checkout.path, 'diff', '--cached', '--name-only'), '')
})

test('standards discovery falls back across CODING_STANDARDS, CONTRIBUTING, AGENTS, CLAUDE, and allows empty', async t => {
  const withFallback = await project(t, {
    'index.mjs': 'export const a = 1\n',
    'AGENTS.md': 'Keep functions small.\n',
    'CLAUDE.md': 'Prefer explicit errors.\n',
  })
  assert.match(withFallback.base.standards, /AGENTS\.md/)
  assert.match(withFallback.base.standards, /Keep functions small/)
  assert.match(withFallback.base.standards, /CLAUDE\.md/)
  assert.deepEqual(withFallback.base.standardsFiles, ['AGENTS.md', 'CLAUDE.md'])

  const withoutStandards = await project(t, { 'index.mjs': 'export const a = 1\n' })
  assert.equal(withoutStandards.base.standards, '')
  assert.deepEqual(withoutStandards.base.standardsFiles, [])

  // Symlinked standards file in Git is still refused
  const symlinked = await project(t, { 'index.mjs': 'export const a = 1\n' })
  await symlink('index.mjs', join(symlinked.config.repo, 'CODING_STANDARDS.md'))
  git(symlinked.config.repo, 'add', 'CODING_STANDARDS.md')
  git(symlinked.config.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Symlink standards')
  await assert.rejects(projectBase(symlinked.config), /CODING_STANDARDS\.md must be a regular/)
})

test('an integration prepares and merges arbitrary regular file changes and rejects symlink entries', async t => {
  const { config, base, home } = await project(t)
  const branch = 'engineering/spec-demo'
  const checkout = await openCheckout(config, base, 'first')
  await checkout.write('docs/spec-note.md', '# Note\n')
  await checkout.write('index.mjs', 'export const value = 2\n')
  const candidate = (await checkout.commit()).commit

  await worktree.createIntegration(base.repo, branch, base.commit)
  const merged = await worktree.inspectIntegration(config, base, { tip: base.commit, candidate }, ({ commit }) => commit)
  assert.equal(git(base.repo, 'show', '-s', '--format=%P', merged), `${base.commit} ${candidate}`)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, merged), true)
  assert.equal(await worktree.integrationTip(base.repo, branch), merged)

  // Tip containing a symlink entry is rejected
  const badCheckout = await openCheckout(config, base, 'bad-link')
  await symlink(join(home, 'nonexistent'), join(badCheckout.path, 'bad-link.txt'))
  git(badCheckout.path, 'add', 'bad-link.txt')
  git(badCheckout.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Add symlink')
  const badTip = git(badCheckout.path, 'rev-parse', 'HEAD')
  await assert.rejects(worktree.inspectIntegration(config, base, { tip: badTip }, () => badTip), /regular/)
})

test('a local tag sharing a branch name does not change approval or worktree provenance', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'same-tag')
  await checkout.write('index.mjs', 'export const value = 4\n')
  const { commit } = await checkout.commit()
  git(base.repo, 'tag', base.branch, base.commit)
  git(base.repo, 'tag', checkout.branch, commit)
  assert.equal((await projectBase(config)).branch, base.branch)
  const source = await worktree.manualCandidate(base.repo, base.commit, commit, { worktree: checkout.path })
  assert.equal(source.worktreeBranch, checkout.branch)
  assert.deepEqual(source.branches, [checkout.branch])
  const result = await mergeDelivered(base.repo, { branch: checkout.branch, commit, base })
  assert.equal(result.merged, commit)
})

test('an integration conflict leaves the original branch and worktrees intact', async t => {
  const { config, base } = await project(t)
  const branch = 'engineering/spec-conflict'
  const candidates = []
  for (const value of [2, 3]) {
    const checkout = await openCheckout(config, base, `change-${value}`)
    await checkout.write('index.mjs', `export const value = ${value}\n`)
    candidates.push((await checkout.commit()).commit)
  }
  await worktree.createIntegration(base.repo, branch, base.commit)
  const first = await worktree.inspectIntegration(config, base, { tip: base.commit, candidate: candidates[0] }, ({ commit }) => commit)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, first), true)
  await assert.rejects(worktree.inspectIntegration(config, base, { tip: first, candidate: candidates[1] }, assert.fail), /CONFLICT/)
  assert.equal(await worktree.integrationTip(base.repo, branch), first)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

test('an empty nested Git root cannot create worktrees in the parent repository', async t => {
  const { home, config, base } = await project(t)
  const nested = join(base.repo, 'nested')
  git(base.repo, 'clone', '-q', '--no-local', base.repo, nested)
  const inner = { ...config, repo: nested }
  const approved = await projectBase(inner)
  await rename(nested, join(home, 'moved'))
  await mkdir(nested)
  const prior = git(base.repo, 'worktree', 'list', '--porcelain')
  await assert.rejects(openCheckout(inner, approved, 'unavailable'), /project changed/i)
  assert.equal(git(base.repo, 'worktree', 'list', '--porcelain'), prior)
})

test('ongoing integration and merge approval do not follow a redirected Git root into an identical clone', async t => {
  const { home, config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'approved')
  await checkout.write('index.mjs', 'export const value = 42\n')
  const { commit } = await checkout.commit()
  const clone = join(home, 'copy')
  git(base.repo, 'clone', '--quiet', '--no-local', base.repo, clone)
  git(clone, 'branch', checkout.branch, commit)
  const original = join(home, 'original')
  await rename(base.repo, original)
  await symlink(clone, base.repo, 'junction')

  const integration = 'engineering/spec-in-progress'
  git(clone, 'branch', integration, base.commit)
  const refs = git(clone, 'show-ref')
  await assert.rejects(worktree.createIntegration(base.repo, 'engineering/spec-new', base.commit), /project changed/i)
  await assert.rejects(worktree.advanceIntegration(base.repo, integration, base.commit, commit), /project changed/i)
  await assert.rejects(worktree.integrationTip(base.repo, integration), /project changed/i)
  await assert.rejects(worktree.branchTip(base.repo, checkout.branch), /project changed/i)
  await assert.rejects(projectBase({ ...config, repo: base.repo }, undefined, base.commit), /project changed/i)
  assert.equal(git(clone, 'show-ref'), refs)
  for (const branch of [undefined, checkout.branch]) {
    await assert.rejects(mergeDelivered(base.repo, { branch, base, commit }), /project changed/i)
    assert.equal(git(clone, 'rev-parse', 'HEAD'), base.commit)
    assert.equal(git(original, 'rev-parse', 'HEAD'), base.commit)
  }
})

test('mergeDelivered performs a --no-ff merge on clean matching target and aborts safely on dirty or conflicted trees', async t => {
  const { config, base } = await project(t)
  const targetBranch = git(config.repo, 'symbolic-ref', '--short', 'HEAD')
  const checkout = await openCheckout(config, base, 'deliver-1')
  await checkout.write('index.mjs', 'export const value = 42\n')
  await checkout.write('docs/release.md', 'Released 42\n')
  const { commit } = await checkout.commit()

  // Refuses dirty target working copy
  await writeFile(join(config.repo, 'untracked.txt'), 'dirty\n')
  await assert.rejects(mergeDelivered(config.repo, { branch: checkout.branch, commit, targetBranch }), /clean/)
  await rm(join(config.repo, 'untracked.txt'))

  // Performs non-fast-forward merge
  const merged = await mergeDelivered(config.repo, { branch: checkout.branch, commit, targetBranch })
  assert.equal(merged.branch, targetBranch)
  assert.equal(merged.merged, commit)
  assert.equal(git(config.repo, 'show', '-s', '--format=%P', merged.mergeCommit), `${base.commit} ${commit}`)
  assert.equal(await readFile(join(config.repo, 'docs/release.md'), 'utf8'), 'Released 42\n')

  // Conflict aborts cleanly without leaving MERGE_HEAD
  const second = await openCheckout(config, base, 'deliver-conflict')
  await second.write('index.mjs', 'export const value = 99\n')
  const conflictCommit = (await second.commit()).commit
  await assert.rejects(mergeDelivered(config.repo, { branch: second.branch, commit: conflictCommit, targetBranch }), /conflict/i)
  assert.equal(git(config.repo, 'status', '--porcelain'), '')
})
