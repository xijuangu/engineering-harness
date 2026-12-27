import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const GIT_GUARDS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

export async function git(cwd, args, signal, { maxBuffer = 512 * 1024, input } = {}) {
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
const activatesMacro = fields => fields.some(field => TEXT_FIELDS.includes(field))
const RESET_CONVERSIONS = ['!diff', '!merge', '!conflict-marker-size', '!whitespace', '!working-tree-encoding', '!ident', '!filter']
const ATTRIBUTE_BUFFER = 64 * 1024 * 1024
const BATCH_SIZE = 2048

// Let Git resolve quoting, nested macros and per-directory overrides.
// Only the text query sees the user file.
async function attributesByPath(cwd, source, input, file, signal, fields = TEXT_FIELDS) {
  const args = file ? ['-c', 'core.attributesFile=' + file] : []
  args.push('check-attr', '-z', '--stdin')
  if (source) args.push('--source=' + source)
  args.push(...fields)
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
  if (value === undefined) return '!' + name
  if (value === 'set') return name
  if (value === 'unset') return '-' + name
  return name + '=' + value
}

// A project may define a macro named "text" that also starts a filter.
// Git evaluates flags right to left, so guard these indirect effects first.
function textRule(pattern, fields, conversions = RESET_CONVERSIONS) {
  const guards = activatesMacro(fields) ? conversions : []
  return [pattern, ...fields, ...guards].join(' ')
}

async function withAttributes(text, run) {
  const path = join(tmpdir(), 'engineering-eol-' + randomUUID())
  await writeFile(path, text, { flag: 'wx', mode: 0o600 })
  try {
    return await run(path)
  } finally {
    await unlink(path)
  }
}

// Shared macros can also affect paths that have no project text default.
// Ask Git about every caller in batches, including those in other directories.
async function inspectCallers(cwd, source, paths, file, signal, inspect) {
  const entries = [...paths]
  for (let start = 0; start < entries.length; start += BATCH_SIZE) {
    const batch = entries.slice(start, start + BATCH_SIZE)
    const input = batch.map(([path]) => path).join('\0') + '\0'
    const resolved = await attributesByPath(cwd, source, input, file, signal, ['--all'])
    for (const [path, caller] of batch) inspect(caller, resolved.get(path))
  }
}

// Mask just this name for a second query with the project in scope.
// The difference includes explicit resets and nested project macros
// without borrowing a sibling macro's fields.
async function macroRules(cwd, file, source, names, signal) {
  if (!names.size) return []
  const user = await readFile(file, 'utf8')
  const result = []
  for (const [name, paths] of names) {
    const pattern = '[attr]' + name
    const fields = new Map()
    // Leave Git's built-in binary definition in effect in the control.
    const mask = pattern + (name === 'binary' ? ' -diff -merge -text' : ' probe-' + randomUUID())
    await withAttributes(user + '\n' + mask + '\n', masked =>
      inspectCallers(cwd, source, paths, masked, signal, ({ text }, without) => {
        for (const field of TEXT_FIELDS) {
          const value = text?.get(field)
          if (without?.get(field) !== value) fields.set(field, attributeField(field, value))
        }
      }))
    if (fields.size) result.push({ pattern, fields: [...fields.values()], paths })
  }
  return result
}

// Ask Git about the actual projection before using it, so we neither
// activate a filter nor turn off an existing project merge driver.
async function protectMacros(cwd, source, macros, rules, signal) {
  const trial = macros.map(({ pattern, fields }) => [pattern, ...fields].join(' '))
  if (!macros.some(({ fields }) => activatesMacro(fields))) return trial
  return withAttributes([...trial, ...rules].join('\n') + '\n', async file => {
    const result = []
    for (const { pattern, fields, paths } of macros) {
      const guards = new Set()
      if (activatesMacro(fields)) {
        await inspectCallers(cwd, source, paths, file, signal, ({ local }, actual) => {
          for (const reset of RESET_CONVERSIONS) {
            const key = reset.slice(1)
            if (actual?.get(key) !== local.get(key)) guards.add(reset)
          }
        })
      }
      result.push(textRule(pattern, fields, guards))
    }
    return result
  })
}

// Git applies the current project's merge driver, and then the resolved
// project's checkout rules. Keep both live, including during merge --abort.
async function attributeTree(cwd, { tree, incoming }, signal) {
  if (!incoming) return tree
  const changed = await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only',
    'HEAD...' + incoming, '--', '.gitattributes', ':(glob)**/.gitattributes'], signal)
  if (changed) return incoming
}

async function checkoutAttributes(cwd, file, context, signal, marker, baseline) {
  const source = await attributeTree(cwd, context, signal)
  const list = ['ls-files', '-z', '--cached']
  const revision = source ?? context.incoming
  if (revision) list.push('--with-tree=' + revision)
  const tracked = (await git(cwd, list, signal, { maxBuffer: ATTRIBUTE_BUFFER })).split('\0').filter(Boolean)
  const paths = [...new Set([...tracked, ...(context.paths ?? [])])]
  const empty = (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, { input: Buffer.alloc(0) })).trim()
  const rules = []
  const names = new Map()
  const overrides = new Set()
  for (let start = 0; start < paths.length; start += BATCH_SIZE) {
    const batch = paths.slice(start, start + BATCH_SIZE)
    const input = batch.join('\0') + '\0'
    const user = await attributesByPath(cwd, source, input, file, signal)
    const project = await attributesByPath(cwd, source, input, baseline, signal, ['--all'])
    const defaults = await attributesByPath(cwd, empty, input, file, signal)
    for (const path of batch) {
      const text = user.get(path)
      const local = project.get(path)
      const fallback = defaults.get(path)
      const specified = key => local?.get(key) !== marker
      const fromUser = key => text?.get(key) !== (specified(key) ? local?.get(key) : undefined)
      if (local) {
        const override = TEXT_FIELDS.some(key => specified(key) && fromUser(key))
        for (const [key, value] of local) {
          if (value !== 'set') continue
          if (override) overrides.add(key)
          if (!names.has(key)) names.set(key, new Map())
          names.get(key).set(path, { local, text })
        }
      }
      if (!fallback && !TEXT_FIELDS.some(fromUser)) continue
      const pattern = JSON.stringify('/' + path.replace(/[\\*?[\]]/g, '\\$&'))
      const fields = TEXT_FIELDS.map(key => attributeField(key, fromUser(key) ? text?.get(key) :
        (context.rollback || specified(key)) ? fallback?.get(key) : undefined))
      rules.push(textRule(pattern, fields))
    }
  }
  if (!rules.length) return
  for (const key of names.keys()) if (!overrides.has(key)) names.delete(key)
  const macros = await macroRules(cwd, file, source, names, signal)
  const definitions = await protectMacros(cwd, source, macros, rules, signal)
  return [...definitions, ...rules].join('\n') + '\n'
}

export async function checkoutGit(cwd, args, signal, context = {}) {
  const worktree = context.worktree ?? cwd
  const { options, file } = await checkoutRules(worktree, signal)
  const info = file && await stat(file).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
  const run = (extra = []) => git(cwd, [...options, ...extra, ...args], signal)
  if (!info?.isFile() || !info.size) return run()

  // A private default distinguishes an absent project rule from an explicit
  // !text reset, even if a merge driver later discards that reset.
  const marker = 'default-' + randomUUID()
  const defaults = '* ' + TEXT_FIELDS.map(key => key + '=' + marker).join(' ') + '\n'
  const attributes = await withAttributes(defaults, path =>
    checkoutAttributes(worktree, file, context, signal, marker, path))
  if (!attributes) return run()
  return withAttributes(attributes, path => run(['-c', 'core.attributesFile=' + path]))
}
