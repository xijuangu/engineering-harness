import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const GIT_GUARDS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

export async function git(cwd, args, signal, maxBuffer = 512 * 1024, input) {
  const command = execute('git', [...GIT_GUARDS, ...args], {
    cwd, signal, timeout: 20_000, maxBuffer,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1',
    },
  })
  const [{ stdout }] = await Promise.all([command, input && pipeline([input], command.child.stdin)])
  return stdout
}

// A clone can depend on system or user settings. Only the read-only config
// queries see these directories. Hooks, filters and ignore files stay isolated.
async function checkoutRules(cwd, signal) {
  const env = { PATH: process.env.PATH, LC_ALL: 'C' }
  for (const key of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'XDG_CONFIG_HOME',
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const config = async (...args) => {
    const { stdout } = await execute('git', [...GIT_GUARDS, 'config', '--null', '--includes', ...args],
      { cwd, env, signal, timeout: 20_000 })
    return stdout.split('\0').slice(0, -1)
  }
  const entries = await config('--show-scope', '--get-regexp', '^core\\.(autocrlf|eol|safecrlf|attributesfile)$')
    .catch(error => {
      // Exit 1 means no matches even if Git printed a startup warning.
      if (error.code !== 1 || error.stdout) throw error
      return []
    })
  const options = []
  let scope
  for (let i = 0; i < entries.length; i += 2) {
    const setting = entries[i + 1].replace('\n', '=')
    if (setting.startsWith('core.attributesfile=')) scope = entries[i]
    else options.push('-c', setting)
  }
  // Repository and worktree attribute files are already read by isolated Git.
  if (scope === 'local' || scope === 'worktree') return { options }
  if (scope) {
    const [file] = await config('--path', '--get', 'core.attributesfile')
    return { options, file: file && resolve(cwd, file) }
  }
  const home = env.HOME || env.USERPROFILE
  const xdg = env.XDG_CONFIG_HOME || (home && join(home, '.config'))
  return { options, file: xdg && join(xdg, 'git', 'attributes') }
}

const TEXT_FIELDS = ['text', 'crlf', 'eol']
const PROJECT_FIELDS = ['filter', 'ident', 'working-tree-encoding', 'diff', 'merge', 'whitespace', 'conflict-marker-size']
const ATTRIBUTE_BUFFER = 64 * 1024 * 1024
const BATCH_SIZE = 2048

// Let Git resolve quoting, nested macros and per-directory overrides.
// Only the text query sees the user file.
async function attributesByPath(cwd, source, input, file, signal) {
  const args = file ? ['-c', 'core.attributesFile=' + file] : []
  args.push('check-attr', '-z', '--stdin')
  if (source) args.push('--source=' + source)
  args.push(...(file ? TEXT_FIELDS : ['--all']))
  const output = (await git(cwd, args, signal, ATTRIBUTE_BUFFER, input)).split('\0')
  const records = new Map()
  for (let i = 0; i + 2 < output.length; i += 3) {
    const [path, name, value] = output.slice(i, i + 3)
    if (value === 'unspecified') continue
    if (!records.has(path)) records.set(path, new Map())
    records.get(path).set(name, value)
  }
  return records
}

function attributeField(name, value) {
  if (value === undefined) return
  if (value === 'set') return name
  if (value === 'unset') return '-' + name
  return name + '=' + value
}

// The incoming tree alone is insufficient when both branches changed
// attributes. Avoid a trial merge (and its merge drivers) otherwise.
async function attributeTree(cwd, { tree, incoming }, signal) {
  if (!incoming) return tree
  const paths = ['--', '.gitattributes', ':(glob)**/.gitattributes']
  const changes = (from, to) => git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--name-only', from, to, ...paths], signal)
  const base = (await git(cwd, ['merge-base', 'HEAD', incoming], signal)).trim()
  if (!await changes(base, incoming)) return
  if (!await changes(base, 'HEAD')) return incoming
  return (await git(cwd, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', incoming], signal)).trim()
}

async function checkoutAttributes(cwd, file, context, signal) {
  const source = await attributeTree(cwd, context, signal)
  const list = ['ls-files', '-z', '--cached']
  const revision = source ?? context.incoming
  if (revision) list.push('--with-tree=' + revision)
  const tracked = (await git(cwd, list, signal, ATTRIBUTE_BUFFER)).split('\0').filter(Boolean)
  const paths = [...new Set([...tracked, ...(context.paths ?? [])])]
  const rules = []
  let changed = false
  for (let start = 0; start < paths.length; start += BATCH_SIZE) {
    const batch = paths.slice(start, start + BATCH_SIZE)
    const input = batch.join('\0') + '\0'
    const user = await attributesByPath(cwd, source, input, file, signal)
    const project = await attributesByPath(cwd, source, input, undefined, signal)
    for (const path of batch) {
      const text = user.get(path)
      const local = project.get(path)
      if (TEXT_FIELDS.some(key => text?.get(key) !== local?.get(key))) changed = true
      const fields = [
        ...TEXT_FIELDS.map(key => attributeField(key, text?.get(key))),
        ...PROJECT_FIELDS.map(key => attributeField(key, local?.get(key))),
      ].filter(Boolean)
      if (!fields.length) continue
      const pattern = JSON.stringify('/' + path.replace(/[\\*?[\]]/g, '\\$&'))
      rules.push([pattern, ...fields].join(' '))
    }
  }
  if (!changed) return
  // Create no persistent objects. Reading from the empty tree prevents
  // project macros from expanding the already resolved attributes again.
  const empty = (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, 1024, Buffer.alloc(0))).trim()
  return { empty, text: rules.join('\n') + '\n' }
}

export async function checkoutGit(cwd, args, signal, context = {}) {
  const worktree = context.worktree ?? cwd
  const { options, file } = await checkoutRules(worktree, signal)
  const info = file && await stat(file).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
  const attributes = info?.isFile() && info.size && await checkoutAttributes(worktree, file, context, signal)
  if (!attributes) return git(cwd, [...options, ...args], signal)
  const path = join(tmpdir(), 'engineering-eol-' + randomUUID())
  await writeFile(path, attributes.text, { flag: 'wx', mode: 0o600 })
  try {
    return await git(cwd, [...options, '--attr-source=' + attributes.empty, '-c', 'core.attributesFile=' + path, ...args], signal)
  } finally {
    await unlink(path)
  }
}
