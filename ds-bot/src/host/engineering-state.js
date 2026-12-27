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

export async function sameProject(record, repo) {
  const stored = record?.project?.repo
  if (!stored || !repo) return false
  if (stored === repo) return true
  // Earlier receipts can contain the platform's alias for a real Git root.
  return await realpath(stored).catch(() => undefined) === repo
}

export function projectRecords(root) {
  async function read(key) {
    const record = await readState(join(root, key))
    if (!record) return
    if (!ticketId.test(record.id) || (record.id !== key && qualified(record.id, record.project.repo) !== key)) {
      throw new Error('Engineering record does not match its directory.')
    }
    return { ...record, [slot]: key }
  }

  async function find(id, project) {
    if (!project?.repo) return
    const first = await read(id)
    if (await sameProject(first, project.repo)) {
      // The alias in an old receipt locates the record, but the roster and
      // subsequent approvals refer to the registry's physical project root.
      return { ...first, project: { ...first.project, repo: project.repo } }
    }
    const scoped = await read(qualified(id, project.repo))
    if (scoped && scoped.project?.repo !== project.repo) throw new Error('Engineering project identity mismatch.')
    return scoped
  }

  async function allocate(record) {
    const key = await read(record.id) ? qualified(record.id, record.project.repo) : record.id
    return { ...record, [slot]: key }
  }

  return { read, find, allocate }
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
