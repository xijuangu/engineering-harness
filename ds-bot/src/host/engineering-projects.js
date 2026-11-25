import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { atomicWrite, inOrder } from './engineering-state.js'
import { projectBase } from './engineering-worktree.js'
import { within } from './folders.js'

const execute = promisify(execFile)

export function defaultWorktreesOf(root, repo) {
  const digest = createHash('sha256').update(repo).digest('hex').slice(0, 12)
  return join(root, 'worktrees', digest)
}

async function canonicalPath(path) {
  if (typeof path !== 'string' || !path) return undefined
  try { return await realpath(path) } catch { return resolve(path) }
}

async function gitRootOf(folder, signal) {
  if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined
  try {
    const { stdout } = await execute('git', ['-C', folder, '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--show-toplevel'], {
      signal, timeout: 5_000, maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
    })
    return await canonicalPath(stdout.trim())
  } catch {
    return undefined
  }
}

export function createProjectRegistry({ root, configured, rt, checkWrite }) {
  const filePath = join(root, 'projects.json')
  const writes = new Map()

  function seededProject() {
    if (typeof configured?.repo !== 'string' || !configured.repo) return undefined
    const worktrees = typeof configured.worktrees === 'string' && configured.worktrees
      ? configured.worktrees
      : defaultWorktreesOf(root, configured.repo)
    return { repo: configured.repo, worktrees, name: basename(configured.repo) || configured.repo }
  }

  async function readRegistry() {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8'))
      return {
        activeByOwner: parsed?.activeByOwner && typeof parsed.activeByOwner === 'object' ? { ...parsed.activeByOwner } : {},
        projects: parsed?.projects && typeof parsed.projects === 'object' ? { ...parsed.projects } : {},
      }
    } catch (error) {
      if (error.code === 'ENOENT') return { activeByOwner: {}, projects: {} }
      throw error
    }
  }

  async function saveRegistry(registry) {
    checkWrite()
    await mkdir(root, { recursive: true, mode: 0o700 })
    await atomicWrite(filePath, `${JSON.stringify(registry, null, 2)}\n`)
  }

  function combinedMap(registry) {
    const map = { ...registry.projects }
    const seed = seededProject()
    if (seed && !map[seed.repo]) map[seed.repo] = seed
    return map
  }

  async function listState(owner, signal) {
    const registry = await readRegistry()
    const projects = combinedMap(registry)
    const workDir = owner === undefined ? undefined : (rt.workDirOf?.({ botId: owner }) ?? rt.botOf?.(owner)?.workDir)
    let active
    if (typeof workDir === 'string' && isAbsolute(workDir)) {
      const canonicalDir = await canonicalPath(workDir)
      const gitRoot = await gitRootOf(workDir, signal)
      active = (gitRoot && projects[gitRoot]) || (canonicalDir && projects[canonicalDir]) || projects[workDir]
    }
    if (!active && owner !== undefined) {
      const chosen = registry.activeByOwner[owner]
      if (chosen && projects[chosen]) active = projects[chosen]
    }
    if (!active) {
      const seed = seededProject()
      if (seed) active = projects[seed.repo]
    }
    if (!active) {
      const all = Object.values(projects)
      if (all.length === 1) active = all[0]
    }
    return {
      activeRepo: active?.repo ?? null,
      active,
      projects: Object.values(projects).sort((a, b) => a.repo.localeCompare(b.repo)),
      workDir: workDir ?? null,
    }
  }

  async function activate(owner, repo, exec) {
    if (exec) {
      const bot = rt.botOf(owner)
      const workDir = await rt.cleanWorkDir(repo)
      if (workDir !== bot.workDir) {
        await rt.approveFolder(exec, { path: workDir, sessions: rt.sessionsOfBot(owner), who: { en: bot.name, zh: ` ${bot.name} ` } })
      }
    }
    await rt.updateBot(owner, { workDir: repo }, exec ? owner : undefined, exec?.agent?.id)
  }

  async function register({ owner, repo, worktrees, name, select = true }, signal, exec) {
    checkWrite()
    if (typeof repo !== 'string' || !isAbsolute(repo)) throw new Error('Engineering project repo must be an absolute directory path.')
    const candidateWorktrees = typeof worktrees === 'string' && worktrees ? worktrees : defaultWorktreesOf(root, await canonicalPath(repo))
    if (!isAbsolute(candidateWorktrees)) throw new Error('Engineering worktrees must be an absolute directory path.')
    const base = await projectBase({ repo, worktrees: candidateWorktrees }, signal)
    const canonicalWorktrees = resolve(typeof worktrees === 'string' && worktrees ? worktrees : defaultWorktreesOf(root, base.repo))
    if (within(canonicalWorktrees, base.repo)) throw new Error('Engineering worktrees must be outside the project repository.')

    const registry = await readRegistry()
    const entry = {
      repo: base.repo,
      worktrees: canonicalWorktrees,
      name: typeof name === 'string' && name.trim() ? name.trim() : (basename(base.repo) || base.repo),
      updatedAt: Date.now(),
    }
    registry.projects[base.repo] = entry
    if (owner !== undefined && select !== false) await activate(owner, entry.repo, exec)
    if (owner !== undefined && (select !== false || !registry.activeByOwner[owner])) {
      registry.activeByOwner[owner] = base.repo
    }
    await saveRegistry(registry)
    return {
      activeRepo: owner !== undefined ? (registry.activeByOwner[owner] ?? null) : entry.repo,
      project: entry,
      projects: Object.values(combinedMap(registry)).sort((a, b) => a.repo.localeCompare(b.repo)),
    }
  }

  async function select({ owner, repo }, exec) {
    checkWrite()
    if (typeof repo !== 'string' || !repo) throw new Error('Select requires a project repository path.')
    const registry = await readRegistry()
    const canonical = await canonicalPath(repo)
    const map = combinedMap(registry)
    const found = map[canonical] ?? map[repo]
    if (!found) throw new Error(`Engineering project is not registered: ${repo}`)
    if (!registry.projects[found.repo]) registry.projects[found.repo] = found
    if (owner !== undefined) {
      await activate(owner, found.repo, exec)
      registry.activeByOwner[owner] = found.repo
    }
    await saveRegistry(registry)
    return {
      activeRepo: found.repo,
      project: found,
      projects: Object.values(registry.projects).sort((a, b) => a.repo.localeCompare(b.repo)),
    }
  }

  async function remove({ owner, repo }) {
    checkWrite()
    if (typeof repo !== 'string' || !repo) throw new Error('Remove requires a project repository path.')
    const registry = await readRegistry()
    const canonical = await canonicalPath(repo)
    const target = registry.projects[canonical] ? canonical : (registry.projects[repo] ? repo : undefined)
    if (!target) throw new Error(`Engineering project is not registered: ${repo}`)
    delete registry.projects[target]
    for (const [key, value] of Object.entries(registry.activeByOwner)) {
      if (value === target) delete registry.activeByOwner[key]
    }
    await saveRegistry(registry)
    return {
      activeRepo: owner !== undefined ? (registry.activeByOwner[owner] ?? null) : null,
      projects: Object.values(combinedMap(registry)).sort((a, b) => a.repo.localeCompare(b.repo)),
    }
  }

  return {
    listState,
    register: (args, signal, exec) => inOrder(writes, filePath, () => register(args, signal, exec)),
    select: (args, exec) => inOrder(writes, filePath, () => select(args, exec)),
    remove: args => inOrder(writes, filePath, () => remove(args)),
  }
}
