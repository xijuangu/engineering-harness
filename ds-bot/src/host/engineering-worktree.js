import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { mergeMessage } from './engineering-messages.js'
import { within } from './folders.js'
import { checkRegisteredRoot, checkSelectedProject } from './engineering-root.js'

const execute = promisify(execFile)
const MAX_FILE = 64_000
const GIT_EVIDENCE_BUFFER = 16 * 1024 * 1024
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const CHECKOUT_NAME = /^[a-z0-9][a-z0-9-]{0,90}$/
const AUTHOR = ['-c', 'user.name=Engineering Harness', '-c', 'user.email=engineering-harness@local.invalid']
const STANDARDS_CANDIDATES = ['CODING_STANDARDS.md', 'CONTRIBUTING.md', 'AGENTS.md', 'CLAUDE.md']
const GIT_GUARDS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

async function git(cwd, args, signal, maxBuffer = 512 * 1024) {
  const { stdout } = await execute('git', [...GIT_GUARDS, ...args], {
    cwd, signal, timeout: 20_000, maxBuffer,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1',
    },
  })
  return stdout
}

// A clone may rely on Git's system or user settings for CRLF conversion. Ask
// Git for just those rules, in precedence order, without enabling global filters.
async function lineEndingOptions(cwd, signal) {
  const env = { PATH: process.env.PATH, LC_ALL: 'C' }
  for (const key of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'XDG_CONFIG_HOME',
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const query = ['config', '--null', '--includes', '--get-regexp', '^core\\.(autocrlf|eol|safecrlf)$']
  const { stdout } = await execute('git', [...GIT_GUARDS, ...query], { cwd, env, signal, timeout: 20_000 })
    .catch(error => {
      if (error.code !== 1 || error.stderr) throw error
      return { stdout: '' } // No matching settings.
    })
  return stdout.split('\0').filter(Boolean).flatMap(entry => ['-c', entry.replace('\n', '=')])
}

async function checkoutGit(cwd, args, signal) {
  const options = await lineEndingOptions(cwd, signal)
  return git(cwd, [...options, ...args], signal)
}

// An onbranch or gitdir include can change the rules in the new worktree.
// Let Git register it before resolving those rules and writing any files.
async function addWorktree(repo, path, commit, branch, signal) {
  const ref = branch ? ['-b', branch] : ['--detach']
  await git(repo, ['worktree', 'add', '--quiet', '--no-checkout', ...ref, path, commit], signal)
  try {
    if (await projectRoot(path, signal) !== path) throw new Error('The new engineering worktree was relocated.')
    await checkoutGit(path, ['read-tree', '-m', '-u', '--no-recurse-submodules', commit], signal)
  } catch (error) {
    // A checkout without an index looks dirty. Roll back only an empty registration.
    const entries = await readdir(path).catch(() => [])
    if (entries.length === 1 && entries[0] === '.git' && await realpath(path) === path) {
      await checkRegisteredRoot(repo)
      await regularMarker(path)
      await removeWorktree(repo, path, true)
    }
    throw error
  }
}

async function removeWorktree(repo, path, force = false) {
  const options = force ? [] : await lineEndingOptions(path)
  await git(repo, [...options, 'worktree', 'remove', ...(force ? ['--force'] : []), path])
}

const gitDiff = (repo, revisions, signal) =>
  git(repo, ['diff', '--no-ext-diff', '--no-textconv', ...revisions], signal, GIT_EVIDENCE_BUFFER)

// Git for Windows prints forward slashes, even for paths supplied by Node.
// Keep POSIX backslashes literal and compare marker paths without following aliases.
const nativeGitPath = path => path.replaceAll('/', sep)

async function projectRoot(repo, signal) {
  const top = await git(repo, ['rev-parse', '--show-toplevel'], signal)
  return realpath(top.trim())
}

async function checkedOutBranch(repo, signal) {
  try {
    const ref = await git(repo, ['symbolic-ref', '--quiet', 'HEAD'], signal)
    return ref.trim().replace(/^refs\/heads\//, '')
  } catch (error) {
    if (error.code !== 1) throw error
    return null
  }
}

async function registeredWorktree(repo, path, signal) {
  const records = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
  return records.split('\0').some(field => field.startsWith('worktree ') && nativeGitPath(field.slice(9)) === path)
}

function validate(config) {
  if (![config?.repo, config?.worktrees].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Engineering requires absolute repo and worktrees paths.')
  }
}

export function safeRelativePath(file) {
  if (typeof file !== 'string' || !file || file.startsWith('/') || file.includes('\0') || file.includes('\\')) {
    throw new Error(`Path must be a safe relative path inside the worktree: ${String(file)}`)
  }
  const segments = file.split('/')
  if (segments.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error(`Path must be a safe relative path inside the worktree: ${file}`)
  }
  return segments
}

async function resolveNoSymlinks(root, file, { mustExist, maxSize = Infinity }) {
  const segments = safeRelativePath(file)
  const physicalRoot = await realpath(root)
  let current = physicalRoot
  for (let i = 0; i < segments.length; i += 1) {
    const isLeaf = i === segments.length - 1
    current = join(current, segments[i])
    let stat
    try {
      stat = await lstat(current)
    } catch (error) {
      if (error.code === 'ENOENT' && !mustExist) {
        if (!within(current, physicalRoot)) throw new Error(`${file} escapes the ticket worktree.`)
        return join(physicalRoot, ...segments)
      }
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error(`${file} must be a regular file in the ticket worktree.`)
    if (!isLeaf && !stat.isDirectory()) throw new Error(`${file} traverses a non-directory entry.`)
    if (isLeaf && mustExist) {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${file} must be a regular file in the ticket worktree.`)
      if (stat.size > maxSize) throw new Error(`${file} exceeds the ticket file limit.`)
    }
  }
  const resolved = await realpath(current)
  if (resolved !== current || !within(resolved, physicalRoot)) {
    throw new Error(`${file} must be a regular file in the ticket worktree.`)
  }
  return resolved
}

async function discoverStandards(repo, commit, signal) {
  const standardsFiles = []
  const sections = []
  for (const name of STANDARDS_CANDIDATES) {
    const entry = await git(repo, ['ls-tree', commit, '--', name], signal)
    if (!entry) continue
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error(`${name} must be a regular Git file.`)
    const content = (await git(repo, ['show', `${commit}:${name}`], signal, GIT_EVIDENCE_BUFFER)).trim()
    if (!content) continue
    standardsFiles.push(name)
    sections.push(`## ${name}\n\n${content}`)
  }
  return { standardsFiles, standards: sections.join('\n\n') }
}

export async function projectBase(config, signal, pinned) {
  validate(config)
  if (pinned !== undefined && !SHA.test(pinned)) throw new Error('An engineering base must be a full commit SHA.')
  const repo = await realpath(config.repo)
  if (pinned !== undefined) checkSelectedProject(config, repo)
  if (await projectRoot(repo, signal) !== repo) throw new Error('Engineering repo must be the Git project root.')
  const commit = (await git(repo, ['rev-parse', `${pinned ?? 'HEAD'}^{commit}`], signal)).trim()
  if (pinned !== undefined && pinned !== commit) throw new Error('The engineering base must name a commit.')
  const { standards, standardsFiles } = await discoverStandards(repo, commit, signal)
  if (pinned !== undefined) return { repo, commit, standards, standardsFiles }
  const branch = await checkedOutBranch(repo, signal)
  return { repo, commit, branch, standards, standardsFiles }
}

async function checkoutPath(config, base, name, signal) {
  if (!CHECKOUT_NAME.test(name) || !SHA.test(base.commit) || await realpath(config.repo) !== base.repo) {
    throw new Error('Invalid engineering worktree identity or base.')
  }
  await checkRegisteredRoot(base.repo, signal)
  const root = resolve(config.worktrees)
  await mkdir(root, { recursive: true })
  const physicalRoot = await realpath(root)
  if (within(physicalRoot, base.repo)) throw new Error('Engineering worktrees must be outside the project checkout.')
  return join(physicalRoot, name)
}

async function verifyCheckout(path, commit, signal) {
  const head = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
  const status = await checkoutGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal)
  if (head !== commit || status !== '') throw new Error('Verification requires a clean candidate at its pinned commit.')
}

async function verifyRegularCommitEntries(repo, baseCommit, targetCommit, signal) {
  const raw = await git(repo, ['diff', '--raw', '-z', '--no-renames', baseCommit, targetCommit], signal)
  if (!raw) throw new Error('A candidate requires at least one committed file change.')
  const tokens = raw.split('\0').filter(Boolean)
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i]
    const file = tokens[i + 1]
    safeRelativePath(file)
    const parts = meta.split(' ')
    const newMode = parts[1]
    const status = parts[4]
    if (!status.startsWith('D') && !/^100(?:644|755)$/.test(newMode)) {
      throw new Error(`${file} must be a regular Git file.`)
    }
  }
}

async function regularMarker(path, message = 'Git worktree marker changed during the Ticket.') {
  const marker = join(path, '.git')
  const stat = await lstat(marker).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error(message)
  return marker
}

function checkoutHandle(path, branch, name, base, signal, expectedMarker) {
  const marker = join(path, '.git')

  async function verifyWorktree() {
    await regularMarker(path)
    if (await realpath(path) !== path || await readFile(marker, 'utf8') !== expectedMarker) {
      throw new Error('Git worktree marker changed during the Ticket.')
    }
  }

  async function read(file) {
    const target = await resolveNoSymlinks(path, file, { mustExist: true, maxSize: MAX_FILE })
    return readFile(target, 'utf8')
  }

  async function write(file, content) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_FILE) throw new Error('The replacement exceeds the ticket file limit.')
    const target = await resolveNoSymlinks(path, file, { mustExist: false })
    await mkdir(dirname(target), { recursive: true })
    const existing = await lstat(target).catch(error => (error.code === 'ENOENT' ? undefined : Promise.reject(error)))
    const mode = existing ? existing.mode & 0o777 : 0o644
    const temp = join(dirname(target), `.engineering-${randomUUID()}`)
    try {
      await writeFile(temp, content, { flag: 'wx', mode })
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async function changes() {
    signal?.throwIfAborted()
    await verifyWorktree()
    const head = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    if (!await isAncestor(path, base.commit, head, signal)) {
      throw new Error('The ticket worktree no longer descends from its pinned base.')
    }
    const status = await checkoutGit(path, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], signal)
    const entries = status.split('\0').filter(Boolean).map(line => ({ code: line.slice(0, 2), file: line.slice(3) }))
    for (const { code, file } of entries) {
      await resolveNoSymlinks(path, file, { mustExist: !code.includes('D') })
    }
    return entries.map(entry => entry.file)
  }

  async function commit(message = 'Implement the project change') {
    const changed = await changes()
    if (changed.length > 0) {
      await checkoutGit(path, ['add', '-A', '--', ...changed], signal)
      await checkoutGit(path, ['diff', '--cached', '--check'], signal)
      await checkoutGit(path, [...AUTHOR, 'commit', '--quiet', '--no-gpg-sign', '-m', message], signal)
    }
    const candidate = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    if (candidate === base.commit) throw new Error('A candidate requires at least one committed file change.')
    await verifyRegularCommitEntries(path, base.commit, candidate, signal)
    const diff = await gitDiff(path, [`${base.commit}...${candidate}`], signal)
    if (!diff) throw new Error('A candidate requires a non-empty diff from its pinned base.')
    return { commit: candidate, diff }
  }

  async function verifyCandidate(candidate) {
    await verifyWorktree()
    await verifyCheckout(path, candidate, signal)
  }

  return { path, branch, name, read, write, changes, commit, verifyCandidate }
}

export async function openCheckout(config, base, name, signal) {
  validate(config)
  const path = await checkoutPath(config, base, name, signal)
  const branch = `engineering/${name}`
  await addWorktree(base.repo, path, base.commit, branch, signal)
  return checkoutHandle(path, branch, name, base, signal, await readFile(join(path, '.git'), 'utf8'))
}

// A failed or interrupted attempt keeps its worktree. Continue in that same
// worktree only when Git still registers it under the configured worktrees root,
// its marker is intact, and its history still descends from the pinned base.
async function retainedWorktree(config, base, retained, signal) {
  validate(config)
  if (typeof retained !== 'string' || !isAbsolute(retained)) throw new Error('A retained Ticket worktree path must be absolute.')
  let root
  try {
    root = await realpath(resolve(config.worktrees))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw new Error('The retained Ticket worktree root is missing.')
  }
  let path
  try {
    path = await realpath(retained)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw new Error('The retained Ticket worktree is missing.')
  }
  if (path !== retained) throw new Error('The retained Ticket worktree was relocated.')
  if (within(path, base.repo)) {
    throw new Error('A retained Ticket worktree must stay outside the project checkout.')
  }
  const name = basename(path)
  if (!within(path, root) || !CHECKOUT_NAME.test(name) || await checkoutPath(config, base, name, signal) !== path) {
    throw new Error('The retained Ticket worktree is outside the configured worktrees root.')
  }
  if (!await registeredWorktree(base.repo, path, signal)) throw new Error('The retained Ticket worktree is not registered with the project.')
  const marker = await regularMarker(path, 'The retained Ticket worktree marker is missing or changed.')
  const expectedMarker = await readFile(marker, 'utf8')
  const pointer = /^gitdir: (.+)\n?$/.exec(expectedMarker)
  if (!pointer) throw new Error('The retained Ticket worktree marker is malformed.')
  const gitDir = await realpath(resolve(path, pointer[1]))
    .catch(() => { throw new Error('The retained Ticket worktree marker points to a missing Git directory.') })
  const repoGitDir = await realpath((await git(base.repo, ['rev-parse', '--absolute-git-dir'], signal)).trim())
  if (!within(gitDir, join(repoGitDir, 'worktrees'))) {
    throw new Error('The retained Ticket worktree marker points outside this project.')
  }
  const backPointer = await readFile(join(gitDir, 'gitdir'), 'utf8').catch(() => '')
  if (nativeGitPath(backPointer.trim()) !== marker) throw new Error('The retained Ticket worktree marker does not match its Git record.')
  const currentBranch = await checkedOutBranch(path, signal)
  return { path, name, currentBranch, expectedMarker }
}

export async function openRetainedCheckout(config, base, { path: retained, branch }, signal) {
  const { path, name, currentBranch, expectedMarker } = await retainedWorktree(config, base, retained, signal)
  if (!currentBranch) throw new Error('The retained Ticket worktree must stay on its Ticket branch.')
  if (branch !== undefined && branch !== currentBranch) {
    throw new Error(`The retained Ticket worktree is on ${currentBranch}, not ${branch}.`)
  }
  const head = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
  if (!await isAncestor(base.repo, base.commit, head, signal)) {
    throw new Error('The retained Ticket worktree no longer descends from its pinned base.')
  }
  return checkoutHandle(path, currentBranch, name, base, signal, expectedMarker)
}

// A manually finished commit is only adopted when it belongs to this project,
// descends from the Ticket base, and its source can be named.
export async function manualCandidate(repoPath, baseCommit, commit, source = {}, signal) {
  requireCommit(baseCommit)
  requireCommit(commit)
  const repo = await realpath(repoPath)
  if (await projectRoot(repo, signal) !== repo) {
    throw new Error('A manual completion must belong to the Git project root.')
  }
  const verified = await git(repo, ['rev-parse', '--verify', `${commit}^{commit}`], signal).catch(() => '')
  if (verified.trim() !== commit) throw new Error('The manual completion commit was not found in this project repository.')
  if (commit === baseCommit) throw new Error('The manual completion must add at least one committed change.')
  if (!await isAncestor(repo, baseCommit, commit, signal)) {
    throw new Error('The manual completion must descend from the Ticket base.')
  }
  const branches = (await git(repo, ['for-each-ref', '--format=%(refname:lstrip=2)', '--points-at', commit, 'refs/heads'], signal))
    .split('\n').filter(Boolean)
  let branch
  let branchTip
  if (source.branch !== undefined) {
    if (typeof source.branch !== 'string' || !source.branch) throw new Error('The source branch must be a local branch name.')
    await git(repo, ['check-ref-format', '--branch', source.branch], signal)
      .catch(() => { throw new Error('The source branch must be a local branch name.') })
    branch = source.branch
    branchTip = (await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], signal).catch(() => '')).trim()
    if (!branchTip) throw new Error(`The source branch ${branch} does not exist in this project.`)
    if (!await isAncestor(repo, commit, branchTip, signal)) {
      throw new Error(`The manual completion is not on the source branch ${branch}.`)
    }
  }
  let worktree
  let worktreeBranch
  if (source.worktree !== undefined) {
    if (typeof source.worktree !== 'string' || !isAbsolute(source.worktree)) throw new Error('The source worktree path must be absolute.')
    worktree = await realpath(source.worktree).catch(() => { throw new Error('The source worktree is missing.') })
    if (!await registeredWorktree(repo, worktree, signal)) throw new Error('The source worktree is not registered with this project.')
    worktreeBranch = await checkedOutBranch(worktree, signal)
    if ((await git(worktree, ['rev-parse', 'HEAD'], signal)).trim() !== commit) {
      throw new Error('The source worktree is not at the manual completion commit.')
    }
  }
  if (!branch && !worktree && branches.length === 0) {
    throw new Error('Supply the local branch or worktree that proves where the manual completion came from.')
  }
  await verifyRegularCommitEntries(repo, baseCommit, commit, signal)
  const diff = await gitDiff(repo, [baseCommit, commit], signal)
  if (!diff) throw new Error('A manual completion requires a non-empty diff from the Ticket base.')
  return { commit, diff, branch, branchTip, worktree, worktreeBranch, branches }
}

export async function openAdoptedCheckout(config, base, name, commit, signal, retained) {
  validate(config)
  requireCommit(commit)
  const path = await checkoutPath(config, base, name, signal)
  if (retained === undefined) {
    await addWorktree(base.repo, path, commit, undefined, signal)
  } else {
    const saved = await retainedWorktree(config, base, retained, signal)
    if (saved.path !== path || saved.currentBranch) throw new Error('The Verifier needs its original detached worktree.')
    await verifyCheckout(path, commit, signal)
  }
  const marker = join(path, '.git')
  const expectedMarker = await readFile(marker, 'utf8')

  async function verifyWorktree() {
    await regularMarker(path)
    if (await realpath(path) !== path || await readFile(marker, 'utf8') !== expectedMarker) {
      throw new Error('Git worktree marker changed during the Ticket.')
    }
  }

  return {
    path, name, commit,
    async verifyUnchanged() {
      await verifyWorktree()
      if ((await git(path, ['rev-parse', 'HEAD'], signal)).trim() !== commit) {
        throw new Error('The verification worktree no longer holds the manual completion.')
      }
      const status = await checkoutGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], signal)
      if (status !== '') throw new Error('Verification changed tracked files in the manual completion.')
    },
  }
}

function integrationRef(branch) {
  if (typeof branch !== 'string' || !/^engineering\/spec-[a-z0-9][a-z0-9-]{0,90}$/.test(branch)) throw new Error('Invalid engineering integration branch.')
  return `refs/heads/${branch}`
}

function requireCommit(commit) {
  if (typeof commit !== 'string' || !SHA.test(commit)) throw new Error('A full Git commit SHA is required.')
}

async function requireDirectRef(repo, ref, signal) {
  try { await git(repo, ['symbolic-ref', '--quiet', ref], signal) } catch (error) {
    if (error.code === 1) return
    throw error
  }
  throw new Error('An integration branch cannot be a symbolic Git reference.')
}

export async function integrationTip(repo, branch, signal) {
  await checkRegisteredRoot(repo, signal)
  const ref = integrationRef(branch)
  let tip
  try { tip = (await git(repo, ['rev-parse', '--verify', '--quiet', ref], signal)).trim() } catch (error) {
    if (error.code !== 1) throw error
    return undefined
  }
  await requireDirectRef(repo, ref, signal)
  return tip
}

export async function createIntegration(repo, branch, commit, signal) {
  requireCommit(commit)
  await checkRegisteredRoot(repo, signal)
  await git(repo, ['update-ref', '--no-deref', integrationRef(branch), commit, '0'.repeat(commit.length)], signal)
}

export async function isAncestor(repo, before, after, signal) {
  requireCommit(before)
  requireCommit(after)
  try { await git(repo, ['merge-base', '--is-ancestor', before, after], signal) } catch (error) {
    if (error.code !== 1) throw error
    return false
  }
  return true
}

// A read may outlive the checkout. Retain the recorded evidence, but never
// treat a failed lookup as a missing branch or permission to accept a gap.
export async function observeBranch(readTip, signal) {
  try {
    return { tip: await readTip() }
  } catch (error) {
    if (signal?.aborted) throw error
    return { unavailable: true, reason: 'Cannot check the project branch. Restore the original Git folder and refresh.' }
  }
}

// The delivery gate follows the Ticket branch so a commit that landed after
// review cannot inherit the earlier candidate's verification or verdicts.
export async function branchTip(repoPath, branch, signal) {
  if (typeof repoPath !== 'string') return undefined
  await checkRegisteredRoot(repoPath, signal)
  if (typeof branch !== 'string' || !branch) return undefined
  try {
    const tip = (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], signal)).trim()
    return tip || undefined
  } catch (error) {
    if (error.code === 1) return undefined
    throw error
  }
}

export async function advanceIntegration(repo, branch, expected, commit, signal) {
  if (!await isAncestor(repo, expected, commit, signal) || expected === commit) throw new Error('Integration updates must advance the verified branch.')
  const ref = integrationRef(branch)
  await requireDirectRef(repo, ref, signal)
  const worktrees = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
  if (worktrees.split('\0').includes(`branch ${ref}`)) throw new Error('The integration branch is checked out in a worktree.')
  await checkRegisteredRoot(repo, signal)
  try { await git(repo, ['update-ref', '--no-deref', ref, commit, expected], signal) } catch (error) {
    if (signal?.aborted || await integrationTip(repo, branch, signal) === expected) throw error
    return false
  }
  return true
}

async function mergeCandidate(repo, candidate, note, signal) {
  const title = (await git(repo, ['show', '-s', '--format=%s', candidate], signal)).trim()
  // Local merge.log settings must not append unfiltered contributor subjects.
  await checkoutGit(repo, [...AUTHOR, 'merge', '--no-log', '--no-ff', '--no-edit', '--no-gpg-sign',
    '-m', mergeMessage(note, title), candidate], signal)
}

export async function inspectIntegration(config, base, { tip, candidate, signal, checkout, ticketId, redact }, inspect) {
  validate(config)
  requireCommit(tip)
  if (candidate !== undefined) requireCommit(candidate)
  const name = checkout ?? `integration-${randomUUID()}`
  if (!/^integration-[0-9a-f-]{36}$/.test(name)) throw new Error('Invalid integration checkout.')
  const path = await checkoutPath(config, base, name, signal)
  // A hard stop can leave the inspection tree registered. A clean shutdown
  // removes it, in which case recreate the same path for the same task.
  const retained = checkout && await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  await openAdoptedCheckout(config, base, name, tip, signal, retained ? path : undefined)
  try {
    if (candidate !== undefined) {
      try { await mergeCandidate(path, candidate, { subject: 'Integrate ticket', id: ticketId, redact }, signal) } catch (error) {
        throw new Error(error.stdout?.trim() || error.message, { cause: error })
      }
    }
    const commit = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    if (candidate !== undefined && (await git(path, ['show', '-s', '--format=%P', commit], signal)).trim() !== `${tip} ${candidate}`) {
      throw new Error('The integration commit must have the pinned tip and candidate as parents.')
    }
    await verifyRegularCommitEntries(path, base.commit, commit, signal)
    await verifyCheckout(path, commit, signal)
    const diff = () => gitDiff(path, [base.commit, commit], signal)
    const result = await inspect({ path, commit, diff, verifyUnchanged: () => verifyCheckout(path, commit, signal) })
    await verifyCheckout(path, commit, signal)
    return result
  } finally {
    await checkRegisteredRoot(base.repo)
    await removeWorktree(base.repo, path, !retained)
  }
}

export async function removeTicketCheckout(config, base, name, candidate) {
  const path = await checkoutPath(config, base, name)
  const entry = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!entry) return
  if (!entry.isDirectory() || await realpath(path) !== path) throw new Error('Cannot clean a relocated Ticket worktree.')
  await verifyCheckout(path, candidate)
  await removeWorktree(base.repo, path)
}

export async function mergeDelivered(repoPath, { branch, commit, base, targetBranch, subject = 'Merge verified change', id, redact }, signal) {
  requireCommit(commit)
  const repo = await realpath(repoPath)
  // A registered path can become a link to another clone of the same commit.
  if (base?.repo) checkSelectedProject(base, repo)
  if (await projectRoot(repo, signal) !== repo) {
    throw new Error('Engineering merge target must be the Git project root.')
  }
  const verified = (await git(repo, ['rev-parse', '--verify', `${commit}^{commit}`], signal)).trim()
  if (verified !== commit) throw new Error('Delivered commit was not found in the repository.')
  if (branch !== undefined) {
    const refTip = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], signal).catch(() => '')
    if (refTip.trim() && refTip.trim() !== commit) {
      throw new Error(`Delivery branch ${branch} no longer points at ${commit}.`)
    }
  }
  const status = await checkoutGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal)
  if (status !== '') throw new Error('Target repository must have a clean working tree before merging.')
  const currentBranch = await checkedOutBranch(repo, signal)
  if (!currentBranch) throw new Error('Target repository HEAD must be on a branch before merging.')
  const expectedBranch = targetBranch ?? base?.branch
  if (expectedBranch === null) throw new Error('Select an explicit target branch for work approved from a detached HEAD.')
  if (expectedBranch !== undefined && currentBranch !== expectedBranch) {
    throw new Error(`Target repository is on ${currentBranch}, expected ${expectedBranch}.`)
  }
  const head = (await git(repo, ['rev-parse', 'HEAD'], signal)).trim()
  if (base && !await isAncestor(repo, base.commit, head, signal)) {
    throw new Error('The target branch does not contain the approved base commit.')
  }
  if (await isAncestor(repo, commit, head, signal)) {
    return { branch: currentBranch, merged: commit, mergeCommit: head, alreadyMerged: true }
  }
  try {
    await mergeCandidate(repo, commit, { subject, id, redact }, signal)
  } catch (error) {
    await checkoutGit(repo, ['merge', '--abort'], signal).catch(() => {})
    throw new Error(error.stdout?.trim() || error.message, { cause: error })
  }
  const mergeCommit = (await git(repo, ['rev-parse', 'HEAD'], signal)).trim()
  return { branch: currentBranch, merged: commit, mergeCommit, alreadyMerged: false }
}
