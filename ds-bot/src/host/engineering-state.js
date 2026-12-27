import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'
import { headOf } from './text.js'

export const ticketId = /^[a-z0-9][a-z0-9-]{0,39}$/
const INLINE_EVIDENCE = 16_000
export const textParam = description => ({ type: 'string', description })

export function checkSelectedProject(project, repo) {
  if (!repo) throw new Error('Confirm the project from the delivery receipt before merging.')
  if (repo !== project?.repo) throw new Error('The selected engineering project changed. Refresh and try again.')
}

// A registered Git root is already canonical. A later redirect to a clone
// must not transfer the user's choice to that clone, even with the same HEAD.
export async function checkRegisteredRoot(repo) {
  checkSelectedProject({ repo }, await realpath(repo))
}

export function checkMergeApproval(expectedCommit, candidate) {
  if (typeof candidate !== 'string' || expectedCommit !== candidate || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate)) {
    throw new Error('Confirm the current candidate by its full SHA. Refresh the delivery and review it again.')
  }
}

export function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 12_000) throw new Error(`${label} must be non-empty and at most 12,000 characters.`)
  return value.trim()
}

export async function atomicWrite(path, content, checkWrite) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await replaceFile(temp, path, checkWrite)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function recordedDiff(file) {
  let diff
  try {
    diff = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('No recorded diff for this delivery.')
    throw error
  }
  return diff
}

export function promptEvidence(text, file) {
  if (!file || text.length <= INLINE_EVIDENCE) return text
  return `${headOf(text, INLINE_EVIDENCE)}\n…\nRead the full saved evidence with the read tool at ${file}.`
}

export async function readState(directory) {
  try { return JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

// The original directory stays with its project. Only a colliding name needs
// qualification. Keep this disk identity out of user-visible IDs and receipts.
const slot = Symbol('engineering record directory')
export const recordKey = record => record[slot] ?? record.id
export const recordId = key => key.split('@')[0]
export const isRecordKey = name => ticketId.test(name) || /^[a-z0-9][a-z0-9-]{0,39}@[a-f0-9]{24}$/.test(name)
const qualified = (id, repo) => `${id}@${createHash('sha256').update(repo).digest('hex').slice(0, 24)}`

export function sameProject(record, repo) {
  return Boolean(repo) && record?.project?.repo === repo
}

export function projectRecords(root) {
  async function read(key) {
    const record = await readState(join(root, key))
    if (!record) return
    if (!ticketId.test(record.id) || (record.id !== key && qualified(record.id, record.project.repo) !== key)) {
      throw new Error('Engineering record does not match its directory.')
    }
    // The approved Git root stays fixed even if an old project alias now points
    // at a different clone. Recovery reads by directory without a selected project.
    const repo = record.base?.repo ?? record.attempts?.at(-1)?.base?.repo ?? record.project?.repo
    return { ...record, project: { ...record.project, repo }, [slot]: key }
  }

  async function find(id, project) {
    if (!project?.repo) return
    const first = await read(id)
    if (sameProject(first, project.repo)) return first
    const scoped = await read(qualified(id, project.repo))
    if (scoped && scoped.project?.repo !== project.repo) throw new Error('Engineering project identity mismatch.')
    return scoped
  }

  async function checkActionProject({ action, id, repo }, project) {
    if (repo !== undefined) checkSelectedProject(project, repo)
    if (action === 'status') return
    if (project?.repo) await checkRegisteredRoot(project.repo)
    if (repo !== undefined || action === 'start') return
    // Older callers can identify work by slug alone while it is unambiguous.
    // With two copies even their attempt numbers and commit IDs can match.
    const keys = await storedIds(root)
    if (keys.filter(key => recordId(key) === id).length > 1) {
      throw new Error('This id exists in more than one project. Supply repo from the intended receipt before changing it.')
    }
  }

  async function allocate(record) {
    const key = await read(record.id) ? qualified(record.id, record.project.repo) : record.id
    return { ...record, [slot]: key }
  }

  return { read, find, allocate, checkActionProject }
}

export async function storedIds(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries.filter(entry => entry.isDirectory() && isRecordKey(entry.name)).map(entry => entry.name)
}

export function inOrder(commands, key, run) {
  const action = (commands.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
  commands.set(key, action)
  return action.finally(() => {
    if (commands.get(key) === action) commands.delete(key)
  })
}
