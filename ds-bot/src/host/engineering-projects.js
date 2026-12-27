import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { atomicWrite, checkSelectedProject, inOrder } from './engineering-state.js'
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
  let seed
  let seedPromise
  let seedStored = false
  // An explicitly supplied initial project comes back on every start, so removing it
  // sticks for this process only; the next start without that argument keeps it gone.
  let seedRemoved = false

  // Canonicalize the initial project once and persist it over any stored entry. A
  // missing or non-Git path is skipped so startup never depends on it.
  function resolveSeed() {
    // The startup project belongs to the Host, so a cancelled request cannot clear it.
    seedPromise ??= resolveSeedOnce()
    return seedPromise
  }

  async function resolveSeedOnce() {
    if (typeof configured?.repo !== 'string' || !configured.repo) return undefined
    const repo = await gitRootOf(configured.repo)
    if (!repo) return undefined
    const path = resolve(configured.repo)
    if (path !== repo) {
      const original = (await readRegistry()).projects[path]
      if (original) {
        seedStored = true
        seed = original
        return seed
      }
    }
    const worktrees = typeof configured.worktrees === 'string' && configured.worktrees
      ? resolve(configured.worktrees)
      : defaultWorktreesOf(root, repo)
    if (within(worktrees, repo)) return undefined
    seed = {
      repo, worktrees,
      name: typeof configured.name === 'string' && configured.name.trim() ? configured.name.trim() : (basename(repo) || repo),
      updatedAt: Date.now(),
    }
    if (rt.readOnly?.() === undefined && rt.ownsHomeLock()) {
      try {
        const registry = await readRegistry()
        registry.projects[repo] = { ...registry.projects[repo], ...seed }
        await saveRegistry(registry)
        seedStored = true
      } catch (error) {
        rt.warn?.('engineering: could not store the initial project: %s', error)
      }
    }
    return seed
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
    await atomicWrite(filePath, `${JSON.stringify(registry, null, 2)}\n`, checkWrite)
  }

  function combinedMap(registry) {
    const map = { ...registry.projects }
    // A stored seed is already the registry entry, so a later runtime registration
    // for the same repository wins; a reading Host still shows the unstored seed.
    if (seed && !seedRemoved && !seedStored) map[seed.repo] = { ...map[seed.repo], ...seed }
    return map
  }

  // An exact registered root identifies the project even while its files are
  // offline. Only resolve an alias or subdirectory that has no identity of its own.
  async function projectAt(projects, workDir, signal) {
    if (typeof workDir !== 'string' || !isAbsolute(workDir)) return
    return projects[resolve(workDir)] ?? projects[await gitRootOf(workDir, signal)] ?? projects[await canonicalPath(workDir)]
  }

  async function listState(owner, signal) {
    await resolveSeed()
    const registry = await readRegistry()
    const projects = combinedMap(registry)
    const workDir = owner === undefined ? undefined : (rt.workDirOf?.({ botId: owner }) ?? rt.botOf?.(owner)?.workDir)
    let active = await projectAt(projects, workDir, signal)
    if (!active && owner !== undefined) {
      const chosen = registry.activeByOwner[owner]
      if (chosen && projects[chosen]) active = projects[chosen]
    }
    if (!active && seed && !seedRemoved) active = projects[seed.repo]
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
    await resolveSeed()
    checkWrite()
    if (typeof repo !== 'string' || !isAbsolute(repo)) throw new Error('Engineering project repo must be an absolute directory path.')
    const candidateWorktrees = typeof worktrees === 'string' && worktrees ? worktrees : defaultWorktreesOf(root, await canonicalPath(repo))
    if (!isAbsolute(candidateWorktrees)) throw new Error('Engineering worktrees must be an absolute directory path.')
    const base = await projectBase({ repo, worktrees: candidateWorktrees }, signal)
    const canonicalWorktrees = resolve(typeof worktrees === 'string' && worktrees ? worktrees : defaultWorktreesOf(root, base.repo))
    if (within(canonicalWorktrees, base.repo)) throw new Error('Engineering worktrees must be outside the project repository.')

    const registry = await readRegistry()
    const original = combinedMap(registry)[resolve(repo)]
    if (original) checkSelectedProject(original, base.repo)
    const entry = {
      ...registry.projects[base.repo],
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
    await resolveSeed()
    checkWrite()
    if (typeof repo !== 'string' || !repo) throw new Error('Select requires a project repository path.')
    const registry = await readRegistry()
    const canonical = await canonicalPath(repo)
    const map = combinedMap(registry)
    const found = map[resolve(repo)] ?? map[canonical]
    if (!found) throw new Error(`Engineering project is not registered: ${repo}`)
    checkSelectedProject(found, canonical)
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
    await resolveSeed()
    checkWrite()
    if (typeof repo !== 'string' || !repo) throw new Error('Remove requires a project repository path.')
    const registry = await readRegistry()
    const canonical = await canonicalPath(repo)
    const map = combinedMap(registry)
    const found = map[resolve(repo)] ?? map[canonical]
    if (!found) throw new Error(`Engineering project is not registered: ${repo}`)
    const target = found.repo
    const workDir = owner === undefined ? undefined : (rt.workDirOf?.({ botId: owner }) ?? rt.botOf?.(owner)?.workDir)
    delete registry.projects[target]
    if (seed?.repo === target) seedRemoved = true
    for (const [key, value] of Object.entries(registry.activeByOwner)) {
      if (value === target) delete registry.activeByOwner[key]
    }
    // Main's own working folder follows the registry: removing its project moves it
    // back to the team workspace instead of leaving a stale folder behind.
    if (owner !== undefined && (await projectAt(map, workDir))?.repo === target) {
      await rt.updateBot(owner, { workDir: '' })
    }
    await saveRegistry(registry)
    return {
      activeRepo: owner !== undefined ? (registry.activeByOwner[owner] ?? null) : null,
      projects: Object.values(combinedMap(registry)).sort((a, b) => a.repo.localeCompare(b.repo)),
    }
  }

  // The engineering Bots prepared for one project and one Main Bot. Kept in the
  // project entry so a restart, a switch back, or a repeated selection reuses the same
  // identities; `saveRoster` is serialized with the other registry writes.
  async function saveRoster({ owner, repo, roster }) {
    await resolveSeed()
    checkWrite()
    if (typeof owner !== 'string' || !owner) throw new Error('An engineering roster belongs to a Main Bot.')
    const registry = await readRegistry()
    const found = registry.projects[repo] ?? combinedMap(registry)[repo]
    if (!found) throw new Error(`Engineering project is not registered: ${repo}`)
    const entry = registry.projects[found.repo] ??= { ...found }
    entry.rosters = { ...entry.rosters, [owner]: roster }
    entry.updatedAt = Date.now()
    await saveRegistry(registry)
    return entry
  }

  return {
    listState,
    async get(repo) {
      await resolveSeed()
      return combinedMap(await readRegistry())[repo]
    },
    register: (args, signal, exec) => inOrder(writes, filePath, () => register(args, signal, exec)),
    select: (args, exec) => inOrder(writes, filePath, () => select(args, exec)),
    remove: args => inOrder(writes, filePath, () => remove(args)),
    saveRoster: args => inOrder(writes, filePath, () => saveRoster(args)),
  }
}
