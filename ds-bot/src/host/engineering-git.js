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
// Git consults the legacy crlf attribute only when text is unspecified.
const textValue = attrs => attrs?.get('text') ?? attrs?.get('crlf')
const activatesMacro = fields => fields.some(field => /^[a-z0-9_.][a-z0-9_.-]*$/i.test(field))
const RESET_CONVERSIONS = ['!diff', '!merge', '!conflict-marker-size', '!whitespace', '!working-tree-encoding', '!ident', '!filter']
const ATTRIBUTE_BUFFER = 64 * 1024 * 1024
const BATCH_SIZE = 2048

// Let Git resolve quoting, nested macros and per-directory overrides.
// Only check-attr sees the original user file. Checkout gets filtered rules.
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

function pathPattern(path) {
  return JSON.stringify('/' + path.replace(/[\\*?[\]]/g, character => '\\' + character))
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

function* pathBatches(paths) {
  for (let start = 0; start < paths.length; start += BATCH_SIZE) {
    const batch = paths.slice(start, start + BATCH_SIZE)
    yield { batch, input: batch.join('\0') + '\0' }
  }
}

// Let Git identify the active definition, including quoted names and
// redefinitions. Keep calls to nested macros as calls: a project can
// cancel a nested name on just one of the files using the outer name.
async function macroRules(cwd, file, empty, names, signal, rules) {
  if (!names.size) return []
  const marker = 'probe-' + randomUUID()
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/)
  const probes = lines.map((line, i) => line && line + ' ' + marker + '=' + i)
  const keys = [...names.keys()]
  const paths = keys.map((key, i) => {
    const path = marker + '-' + i
    probes.push('/' + path + ' !' + marker, '/' + path + ' ' + key)
    return path
  })
  const active = await withAttributes(probes.join('\n') + '\n', probe =>
    attributesByPath(cwd, empty, paths.join('\0') + '\0', probe, signal, [marker]))
  const fieldsByName = new Map()
  for (const [i, name] of keys.entries()) {
    const line = lines[active.get(paths[i])?.get(marker)]
    if (!line) continue
    const body = line.trim().replace(/^(?:"(?:\\.|[^"\\])*"|\S+)\s*/, '')
    fieldsByName.set(name, body.split(/[ \t]+/))
  }

  // A macro named ident can supply text rules. Referencing it by name
  // would also switch on identifier expansion in the checkout.
  function textFieldsOf(name, stack = new Set()) {
    if (stack.has(name)) return []
    const tokens = fieldsByName.get(name) ?? []
    return tokens.flatMap(token => {
      if (TEXT_FIELDS.includes(token.replace(/^[-!]/, '').split('=')[0])) return [token]
      if (!names.has(token)) return []
      if (RESET_CONVERSIONS.includes('!' + token)) {
        const nested = textFieldsOf(token, new Set([...stack, name]))
        if (!nested.some(field => /^[-!]?text(?:=|$)/.test(field))) return nested
        // With text unspecified, Git reads crlf as its equivalent. Use
        // this per-file slot so !ident can cancel the inner rule without
        // enabling identifier expansion in any file.
        for (const [path, attrs] of names.get(name)) {
          rules.push(textRule(pathPattern(path), [attributeField('crlf', textValue(attrs))]))
        }
        return nested.map(field => /^[-!]?text(?:=|$)/.test(field) ? '!text' : field)
      }
      return [token]
    })
  }
  const definitions = []
  for (const name of fieldsByName.keys()) {
    const fields = textFieldsOf(name)
    if (fields.length) definitions.push({ pattern: '[attr]' + name, fields, paths: names.get(name).keys() })
  }
  return definitions
}

async function conversionGuards(cwd, sources, paths, file, signal) {
  const guards = new Set()
  for (const { batch, input } of pathBatches([...paths])) {
    for (const source of sources) {
      const local = await attributesByPath(cwd, source, input, undefined, signal, ['--all'])
      const projected = await attributesByPath(cwd, source, input, file, signal, ['--all'])
      for (const path of batch) {
        const original = local.get(path)
        // A definition and its first caller may arrive on opposite
        // sides. A filter used by one file is not authority for another.
        if (!original?.has('filter')) guards.add('!filter')
        for (const reset of RESET_CONVERSIONS) {
          const key = reset.slice(1)
          if (projected.get(path)?.get(key) !== original?.get(key)) guards.add(reset)
        }
      }
    }
  }
  return guards
}

// Compare with project-only attributes on both sides of a merge. An
// unrelated .gitattributes added on the incoming branch must not hide
// a filter introduced on the target branch.
async function protectMacros(cwd, sources, macros, rules, signal) {
  const trial = macros.map(({ pattern, fields }) => [pattern, ...fields].join(' '))
  if (!macros.some(({ fields }) => activatesMacro(fields))) return trial
  return withAttributes([...trial, ...rules].join('\n') + '\n', async file => {
    const result = []
    for (const { pattern, fields, paths } of macros) {
      const guards = activatesMacro(fields) ? await conversionGuards(cwd, sources, paths, file, signal) : []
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

// Keep both views until the merge is resolved. A user macro may first
// be called on the target for a path that exists only on the incoming side.
function collectAttributeRules(state, path, resolved, local, fallback) {
  const { marker, rules, names, overrides, rollback } = state
  const specified = key => local?.get(key) !== marker
  const fromUser = key => resolved?.get(key) !== (specified(key) ? local?.get(key) : undefined)
  const override = TEXT_FIELDS.some(key => specified(key) && fromUser(key))
  for (const attrs of [local, resolved]) {
    if (!attrs) continue
    for (const [key, value] of attrs) {
      if (value !== 'set') continue
      if (override) overrides.add(key)
      if (!names.has(key)) names.set(key, new Map())
      const callers = names.get(key)
      if (!callers.has(path)) callers.set(path, resolved)
    }
  }
  const incoming = rules.get(path)
  if (incoming) {
    // A cancelled macro can leave the target on autocrlf while the incoming
    // file becomes raw. Git may re-read the CRLF checkout during merge.
    // Auto with LF output accepts that input and writes the new blob as-is.
    if (incoming.raw && textValue(resolved) !== 'unset') {
      if (!incoming.projectCrlf) incoming.fields = ['text=auto', '!crlf', 'eol=lf']
      else if (incoming.ident && !resolved?.has('ident')) state.cancelledIdent.add(path)
    }
    return
  }
  if (!fallback && !TEXT_FIELDS.some(fromUser)) return
  // A raw user default can be overridden by a project text rule.
  const raw = textValue(resolved) === 'unset' && fromUser(resolved.has('text') ? 'text' : 'crlf')
  const fields = TEXT_FIELDS.map(key => attributeField(key, fromUser(key) ? resolved?.get(key) :
    (rollback || specified(key)) ? fallback?.get(key) : undefined))
  rules.set(path, { raw, fields, projectCrlf: local?.get('eol') === 'crlf', ident: resolved?.get('ident') === 'set' })
}

// A retained project eol=crlf overrides a user eol=lf. Let Git honour the
// project's !ident until it switches trees, using only the macro's text
// setting. Never activate identifier expansion on an actual $Id marker.
async function restoreCancelledIdent(cwd, source, state, signal) {
  for (const path of state.cancelledIdent) {
    const marker = await git(cwd, ['grep', '--no-textconv', '-q', '-F', '-e', '$Id', 'HEAD', source,
      '--', ':(literal)' + path], signal).then(() => true, error => {
      if (error.code === 1) return false
      throw error
    })
    if (marker) continue
    state.overrides.add('ident')
    const rule = state.rules.get(path)
    rule.fields = ['ident']
    rule.guards = RESET_CONVERSIONS.filter(field => field !== '!ident')
  }
}

async function checkoutAttributes(cwd, file, context, signal, marker, baseline) {
  const source = await attributeTree(cwd, context, signal)
  const list = ['ls-files', '-z', '--cached']
  const revision = source ?? context.incoming
  if (revision) list.push('--with-tree=' + revision)
  const tracked = (await git(cwd, list, signal, { maxBuffer: ATTRIBUTE_BUFFER })).split('\0').filter(Boolean)
  const paths = [...new Set([...tracked, ...(context.paths ?? [])])]
  const empty = (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, { input: Buffer.alloc(0) })).trim()
  const rules = new Map()
  const names = new Map()
  const state = { marker, rules, names, overrides: new Set(), cancelledIdent: new Set(), rollback: context.rollback }
  const sources = context.incoming && source ? [source, undefined] : [source]
  for (const { batch, input } of pathBatches(paths)) {
    const defaults = await attributesByPath(cwd, empty, input, file, signal)
    for (const view of sources) {
      const user = await attributesByPath(cwd, view, input, file, signal, ['--all'])
      const project = await attributesByPath(cwd, view, input, baseline, signal, ['--all'])
      for (const path of batch) collectAttributeRules(state, path, user.get(path), project.get(path), defaults.get(path))
    }
  }
  if (!rules.size) return
  await restoreCancelledIdent(cwd, source, state, signal)
  for (const key of names.keys()) if (!state.overrides.has(key)) names.delete(key)
  const attributes = [...rules].map(([path, { fields, guards }]) => textRule(pathPattern(path), fields, guards))
  const macros = await macroRules(cwd, file, empty, names, signal, attributes)
  const definitions = await protectMacros(cwd, sources, macros, attributes, signal)
  return [...definitions, ...attributes].join('\n') + '\n'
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
