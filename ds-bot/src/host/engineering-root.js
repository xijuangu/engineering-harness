import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const PROJECT_CHANGED = 'The selected engineering project changed. Refresh and try again.'

export async function canonicalPath(path) {
  if (typeof path !== 'string' || !path) return undefined
  try { return await realpath(path) } catch { return resolve(path) }
}

export async function gitRootOf(folder, signal) {
  if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined
  try {
    const { stdout } = await execute('git', ['-C', folder, '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--show-toplevel'], {
      signal, timeout: 5_000, maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
    })
    return await canonicalPath(stdout.trim())
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}

export function checkSelectedProject(project, repo) {
  if (!repo) throw new Error('Confirm the project from the delivery receipt before merging.')
  if (repo !== project?.repo) throw new Error(PROJECT_CHANGED)
}

// An empty mount point can have the correct physical path while Git reports
// a parent repository. Only the original Git root may supply facts or take work.
export async function checkRegisteredRoot(repo, signal) {
  if (await gitRootOf(repo, signal) !== repo) throw new Error(PROJECT_CHANGED)
}
