import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ticketId = /^[a-z0-9][a-z0-9-]{0,39}$/
const MAX_DIFF = 128_000
export const textParam = description => ({ type: 'string', description })

export function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 12_000) throw new Error(`${label} must be non-empty and at most 12,000 characters.`)
  return value.trim()
}

export async function atomicWrite(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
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
  if (diff.length > MAX_DIFF) throw new Error('The recorded delivery diff is too large to show.')
  return diff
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
