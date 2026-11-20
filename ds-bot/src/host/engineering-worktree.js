import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { within } from './folders.js'

const execute = promisify(execFile)
const MAX_DIFF = 48_000
const MAX_FILE = 32_000
const SAFE_PATH = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const CHECKOUT_NAME = /^[a-z0-9][a-z0-9-]{0,90}$/
const AUTHOR = ['-c', 'user.name=Engineering Harness', '-c', 'user.email=engineering-harness@local.invalid']

export function testText(result) {
  return result.runs.map(run => [`Command: ${JSON.stringify(run.command)}`, `Exit code: ${run.exitCode}`, '', run.stdout, run.stderr].join('\n')).join('\n')
}

async function git(cwd, args, signal) {
  const { stdout } = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, signal, timeout: 20_000, maxBuffer: 256 * 1024,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1',
    },
  })
  return stdout
}

function validate(config) {
  if (![config.repo, config.worktrees].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Engineering requires absolute repo and worktrees paths.')
  }
  const { sourceFiles, testFiles } = config
  if (![sourceFiles, testFiles].every(files => Array.isArray(files) && files.length > 0)) {
    throw new Error('Engineering requires sourceFiles and testFiles.')
  }
  const files = [...sourceFiles, ...testFiles]
  if (new Set(files).size !== files.length || files.some(path => typeof path !== 'string' || !SAFE_PATH.test(path) || path === 'CODING_STANDARDS.md')) {
    throw new Error('Engineering file lists must contain distinct relative paths and exclude CODING_STANDARDS.md.')
  }
  return files
}

async function requireStandardsFile(repo, commit, signal) {
  const entry = await git(repo, ['ls-tree', commit, '--', 'CODING_STANDARDS.md'], signal)
  if (!/^100(?:644|755) blob /.test(entry)) throw new Error('The pinned CODING_STANDARDS.md must be a regular Git file.')
}

export async function projectBase(config, signal, pinned) {
  validate(config)
  if (pinned !== undefined && !SHA.test(pinned)) throw new Error('An engineering base must be a full commit SHA.')
  const repo = await realpath(config.repo)
  if ((await git(repo, ['rev-parse', '--show-toplevel'], signal)).trim() !== repo) throw new Error('Engineering repo must be the Git project root.')
  const commit = (await git(repo, ['rev-parse', `${pinned ?? 'HEAD'}^{commit}`], signal)).trim()
  if (pinned !== undefined && pinned !== commit) throw new Error('The engineering base must name a commit.')
  await requireStandardsFile(repo, commit, signal)
  const standards = await git(repo, ['show', `${commit}:CODING_STANDARDS.md`], signal)
  if (!standards.trim() || standards.length > MAX_FILE) throw new Error('The pinned CODING_STANDARDS.md must be non-empty and fit the review input.')
  return { repo, commit, standards }
}

async function checkoutPath(config, base, name) {
  if (!CHECKOUT_NAME.test(name) || !SHA.test(base.commit) || await realpath(config.repo) !== base.repo) {
    throw new Error('Invalid engineering worktree identity or base.')
  }
  const root = resolve(config.worktrees)
  await mkdir(root, { recursive: true })
  const physicalRoot = await realpath(root)
  if (within(physicalRoot, base.repo)) throw new Error('Engineering worktrees must be outside the project checkout.')
  return join(physicalRoot, name)
}

async function verifyCheckout(path, commit, signal) {
  const head = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
  const status = await git(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal)
  if (head !== commit || status !== '') throw new Error('Verification requires a clean candidate at its pinned commit.')
}

async function regularFile(path, file) {
  const target = join(path, file)
  const stat = await lstat(target)
  if (!stat.isFile() || stat.nlink !== 1 || await realpath(target) !== target) throw new Error(`${file} must be a regular file in the ticket worktree.`)
  if (stat.size > MAX_FILE) throw new Error(`${file} exceeds the ticket file limit.`)
  return target
}

export async function openCheckout(config, base, name, signal) {
  const files = validate(config)
  const path = await checkoutPath(config, base, name)
  await requireStandardsFile(base.repo, base.commit, signal)
  const branch = `engineering/${name}`
  await git(base.repo, ['worktree', 'add', '--quiet', '-b', branch, path, base.commit], signal)

  async function approvedFile(file) {
    if (!files.includes(file)) throw new Error(`${file} is outside the ticket file list.`)
    return regularFile(path, file)
  }

  async function read(file) {
    return readFile(await approvedFile(file), 'utf8')
  }

  async function write(file, content) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_FILE) throw new Error('The replacement exceeds the ticket file limit.')
    const target = await approvedFile(file)
    const temp = join(dirname(target), `.engineering-${randomUUID()}`)
    try {
      await writeFile(temp, content, { flag: 'wx', mode: (await lstat(target)).mode & 0o777 })
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async function changes() {
    signal?.throwIfAborted()
    const head = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    if (head !== base.commit) throw new Error('The ticket worktree no longer points at its pinned base.')
    const status = await git(path, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], signal)
    const changed = status.split('\0').filter(Boolean).map(line => line.slice(3))
    await Promise.all(changed.map(approvedFile))
    return changed
  }

  async function commit() {
    const changed = await changes()
    if (!config.sourceFiles.some(file => changed.includes(file)) || !config.testFiles.some(file => changed.includes(file))) {
      throw new Error('A candidate requires both source and test changes.')
    }
    await git(path, ['add', '--', ...changed], signal)
    await git(path, ['diff', '--cached', '--check'], signal)
    const diff = await git(path, ['diff', '--cached', '--no-ext-diff', '--no-textconv', base.commit], signal)
    if (diff.length > MAX_DIFF) throw new Error('The candidate diff exceeds the review budget.')
    await git(path, [...AUTHOR,
      'commit', '--quiet', '--no-gpg-sign', '-m', `Implement ${name}`], signal)
    const candidate = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    const pinnedDiff = await git(path, ['diff', '--no-ext-diff', '--no-textconv', `${base.commit}...${candidate}`], signal)
    if (pinnedDiff !== diff) throw new Error('The committed diff changed after candidate verification.')
    return { commit: candidate, diff: pinnedDiff }
  }

  await Promise.all(files.map(approvedFile))
  return { path, branch, read, write, changes, commit, verifyCandidate: candidate => verifyCheckout(path, candidate, signal) }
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

export async function advanceIntegration(repo, branch, expected, commit, signal) {
  if (!await isAncestor(repo, expected, commit, signal) || expected === commit) throw new Error('Integration updates must advance the verified branch.')
  const ref = integrationRef(branch)
  await requireDirectRef(repo, ref, signal)
  const worktrees = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
  if (worktrees.split('\0').includes(`branch ${ref}`)) throw new Error('The integration branch is checked out in a worktree.')
  try { await git(repo, ['update-ref', '--no-deref', ref, commit, expected], signal) } catch (error) {
    if (signal?.aborted || await integrationTip(repo, branch, signal) === expected) throw error
    return false
  }
  return true
}

export async function inspectIntegration(config, base, { tip, candidate, signal }, inspect) {
  const files = validate(config)
  requireCommit(tip)
  if (candidate !== undefined) requireCommit(candidate)
  const path = await checkoutPath(config, base, `integration-${randomUUID()}`)
  await git(base.repo, ['worktree', 'add', '--detach', '--quiet', path, tip], signal)
  try {
    if (candidate !== undefined) {
      try { await git(path, [...AUTHOR, 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', candidate], signal) } catch (error) {
        throw new Error(error.stdout?.trim() || error.message, { cause: error })
      }
    }
    const commit = (await git(path, ['rev-parse', 'HEAD'], signal)).trim()
    if (candidate !== undefined && (await git(path, ['show', '-s', '--format=%P', commit], signal)).trim() !== `${tip} ${candidate}`) {
      throw new Error('The integration commit must have the pinned tip and candidate as parents.')
    }
    const changed = await git(path, ['diff', '--name-only', '-z', '--no-renames', base.commit, commit], signal)
    const outside = changed.split('\0').find(file => file && !files.includes(file))
    if (outside) throw new Error(`${outside} is outside the approved integration file list.`)
    await Promise.all(files.map(file => regularFile(path, file)))
    await verifyCheckout(path, commit, signal)
    const diff = async () => {
      const text = await git(path, ['diff', '--no-ext-diff', '--no-textconv', base.commit, commit], signal)
      if (text.length > MAX_DIFF) throw new Error('The integrated diff exceeds the review budget.')
      return text
    }
    const result = await inspect({ path, commit, diff })
    await verifyCheckout(path, commit, signal)
    return result
  } finally {
    await git(base.repo, ['worktree', 'remove', '--force', path])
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
  await git(base.repo, ['worktree', 'remove', path])
}

export async function runNodeTests(ctx, path, files, signal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const sandbox = ctx.get('sandbox')
  const subprocess = ctx.get('subprocess')
  if (!sandbox || !subprocess) throw new Error('Engineering tests require DSH sandbox and subprocess services.')
  // In this Node permission mode, a CLI run only loads the first positional file.
  // Keep a single deadline while collecting separate TAP evidence for each file.
  const runs = []
  for (const file of files) runs.push(await runTestFile({ sandbox, subprocess, path, file, timeout }))
  const executed = runs.reduce((total, run) => total + run.executed, 0)
  const failure = runs.find(run => run.exitCode !== 0)
  return { runs, executed, exitCode: failure ? failure.exitCode : 0,
    passed: executed > 0 && runs.every(run => run.passed),
    assertionFailed: runs.some(run => run.assertionFailed) && runs.every(run => run.passed || run.assertionFailed) }
}

async function runTestFile({ sandbox, subprocess, path, file, timeout }) {
  timeout.throwIfAborted()
  const argv = [process.execPath, '--permission', `--allow-fs-read=${path}`, '--test', '--test-isolation=none', '--test-reporter=tap', `./${file}`]
  const confined = await sandbox.confine(argv, { mode: 'read-only', workspaceRoot: path }, timeout)
  if (confined.enforcement !== 'full') throw new Error('Engineering tests require full read-only sandbox enforcement.')
  const child = subprocess.spawn({
    argv: confined.argv, cwd: path, signal: timeout, graceMs: 200,
    env: { NODE_OPTIONS: undefined, NODE_PATH: undefined, NO_COLOR: '1' },
    stdio: { stdin: 'ignore', stdout: { maxBytes: 64_000 }, stderr: { maxBytes: 16_000 } },
  })
  let result
  let drained
  try {
    result = await child.done
  } finally {
    child.terminate()
    drained = await child.waitForExit(AbortSignal.timeout(3_000)).catch(() => false)
  }
  if (!drained) throw new Error('Engineering test process did not exit.')
  timeout.throwIfAborted()
  const stdout = child.collected.stdout.readFrom(0)
  const stderr = child.collected.stderr.readFrom(0)
  if (stdout.lossy || stderr.lossy) throw new Error('Engineering test output exceeds the evidence budget.')
  const text = stdout.text.replaceAll('\r\n', '\n').trimEnd()
  const summary = /\n1\.\.\d+\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms [\d.]+$/.exec(text)
  const [tests, suites, pass, fail, cancelled, skipped, todo] = summary?.slice(1).map(Number) ?? []
  const valid = text.startsWith('TAP version 13\n') && cancelled === 0 && tests === pass + fail + skipped + todo
  const name = /^# Subtest: (.*)$/m.exec(text)?.[1]
  // Node also reports a file it merely loaded as one test, named after the file.
  const fileOnly = tests === 1 && suites === 0 && name?.replace(/\\+/g, '/') === file
  const executed = valid && !fileOnly ? pass + fail : 0
  return {
    command: ['node', ...argv.slice(1)], exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text,
    executed, passed: valid && result.exitCode === 0 && fail === 0,
    assertionFailed: valid && result.exitCode === 1 && executed > 0 && fail > 0
      && /^\s*not ok\b/m.test(text) && /^\s+code: ['"]?ERR_ASSERTION['"]?\s*$/m.test(text),
  }
}
