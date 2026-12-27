import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'
import { headOf } from './text.js'

export const ticketId = /^[a-z0-9][a-z0-9-]{0,39}$/
const INLINE_EVIDENCE = 16_000
export const textParam = description => ({ type: 'string', description })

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

export async function storedIds(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries.filter(entry => entry.isDirectory() && ticketId.test(entry.name)).map(entry => entry.name)
}

export function inOrder(commands, key, run) {
  const action = (commands.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
  commands.set(key, action)
  return action.finally(() => {
    if (commands.get(key) === action) commands.delete(key)
  })
}
