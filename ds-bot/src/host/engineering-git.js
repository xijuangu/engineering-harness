import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const GIT_GUARDS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

export async function git(cwd, args, signal, { maxBuffer = 512 * 1024, input, objects } = {}) {
  const command = execute('git', [...GIT_GUARDS, ...args], {
    cwd, signal, timeout: 20_000, maxBuffer,
    env: {
      ...(objects && { GIT_OBJECT_DIRECTORY: objects }),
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
const MERGE_FIELDS = ['diff', 'merge', 'conflict-marker-size']
const CHECKOUT_FIELDS = ['whitespace', 'working-tree-encoding', 'ident', 'filter']
const ATTRIBUTE_BUFFER = 64 * 1024 * 1024
const BATCH_SIZE = 2048

// Let Git resolve quoting, nested macros and per-directory overrides.
// Only the text query sees the user file.
async function attributesByPath(cwd, source, input, file, signal) {
  const args = file ? ['-c', 'core.attributesFile=' + file] : []
  args.push('check-attr', '-z', '--stdin')
  if (source) args.push('--source=' + source)
  args.push(...(file ? TEXT_FIELDS : ['--all']))
  const output = (await git(cwd, args, signal, { maxBuffer: ATTRIBUTE_BUFFER, input })).split('\0')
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
  // Private info/attributes macros are still active with an empty source.
  // Make absent values explicit so a text flag cannot enable a filter.
  if (value === undefined) return '!' + name
  if (value === 'set') return name
  if (value === 'unset') return '-' + name
  return name + '=' + value
}

// A user macro may be referenced by either side's new attributes. Only
// calculate a combined tree if both sets of attributes have changed.
async function attributeTree(cwd, { tree, incoming }, signal) {
  if (!incoming) return tree
  const base = (await git(cwd, ['merge-base', 'HEAD', incoming], signal)).trim()
  const changed = tip => git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only',
    base, tip, '--', '.gitattributes', ':(glob)**/.gitattributes'], signal)
  if (!await changed(incoming)) return
  const head = (await git(cwd, ['rev-parse', 'HEAD'], signal)).trim()
  if (base === head || !await changed(head)) return incoming

  // Use the same objects without the local config. A custom merge driver
  // must run only for the actual merge, never for the attribute lookup.
  const objects = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], signal)).trimEnd()
  const format = (await git(cwd, ['rev-parse', '--show-object-format'], signal)).trim()
  const dir = await mkdtemp(join(tmpdir(), 'engineering-attributes-'))
  try {
    await git(dir, ['init', '--bare', '--quiet', '--template=', '--object-format=' + format], signal)
    const result = await git(dir, ['--attr-source=' + head, 'merge-tree', '--write-tree', head, incoming], signal, { objects })
      .catch(error => {
        // A local merge driver can still resolve conflicts in this provisional tree.
        if (error.code === 1 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n/.test(error.stdout)) return error.stdout
        throw error
      })
    return result.split('\n')[0]
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function checkoutAttributes(cwd, file, context, signal) {
  const source = await attributeTree(cwd, context, signal)
  const list = ['ls-files', '-z', '--cached']
  const revision = source ?? context.incoming
  if (revision) list.push('--with-tree=' + revision)
  const tracked = (await git(cwd, list, signal, { maxBuffer: ATTRIBUTE_BUFFER })).split('\0').filter(Boolean)
  const paths = [...new Set([...tracked, ...(context.paths ?? [])])]
  const empty = (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, { input: Buffer.alloc(0) })).trim()
  const userRules = []
  const resolvedRules = []
  let overridesProject = false
  for (let start = 0; start < paths.length; start += BATCH_SIZE) {
    const batch = paths.slice(start, start + BATCH_SIZE)
    const input = batch.join('\0') + '\0'
    const user = await attributesByPath(cwd, source, input, file, signal)
    const project = await attributesByPath(cwd, source, input, undefined, signal)
    // The branch being merged into chooses the merge driver, even when
    // the incoming changes also redefine it.
    const target = context.incoming && source ? await attributesByPath(cwd, undefined, input, undefined, signal) : project
    // Abort checks the in-progress files before restoring HEAD. Git must
    // be able to switch the project's attributes during the operation.
    const defaults = context.rollback ? await attributesByPath(cwd, empty, input, file, signal) : undefined
    for (const path of batch) {
      const text = user.get(path)
      const local = project.get(path)
      const fallback = defaults?.get(path)
      const fromUser = key => text?.get(key) !== local?.get(key)
      const pattern = JSON.stringify('/' + path.replace(/[\\*?[\]]/g, '\\$&'))
      if (fallback || TEXT_FIELDS.some(fromUser)) {
        if (TEXT_FIELDS.some(key => local?.has(key) && fromUser(key))) overridesProject = true
        const fields = [
          ...TEXT_FIELDS.map(key => attributeField(key, fromUser(key) ? text?.get(key) : fallback?.get(key))),
          ...MERGE_FIELDS.map(key => '!' + key),
          ...CHECKOUT_FIELDS.map(key => '!' + key),
        ]
        userRules.push([pattern, ...fields].join(' '))
      }
      if (!text && !local && !target.has(path)) continue
      const fields = [
        ...TEXT_FIELDS.map(key => attributeField(key, text?.get(key))),
        ...MERGE_FIELDS.map(key => attributeField(key, target.get(path)?.get(key))),
        ...CHECKOUT_FIELDS.map(key => attributeField(key, local?.get(key))),
      ]
      resolvedRules.push([pattern, ...fields].join(' '))
    }
  }
  if (!userRules.length) return
  // Keep project rules live, so a merge uses the current driver and checks
  // out files with the rules actually chosen by that driver. Only a project
  // invoking a user macro above its own default needs resolved values.
  if (overridesProject && !context.rollback) return { source: ['--attr-source=' + empty], text: resolvedRules.join('\n') + '\n' }
  return { source: [], text: userRules.join('\n') + '\n' }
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
    return await git(cwd, [...options, ...attributes.source, '-c', 'core.attributesFile=' + path, ...args], signal)
  } finally {
    await unlink(path)
  }
}
