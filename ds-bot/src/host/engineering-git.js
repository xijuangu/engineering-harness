import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, stat, unlink, writeFile } from 'node:fs/promises'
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

const FIELD = /^([-!]?)([\w.][\w.-]*)(=.*)?$/
const TEXT_FIELD = /^(?:text|crlf|eol)$/
const NON_TEXT = new Set(['filter', 'ident', 'working-tree-encoding', 'diff', 'merge', 'whitespace', 'conflict-marker-size'])
const MACRO = /^\[attr\]([\w.][\w.-]*)$/

// Keep the pattern intact. Git must apply the actual project's attributes at
// merge time, even if its branch has moved since the candidate was prepared.
function attributeRules(text) {
  const rules = []
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^[ \t]*("(?:\\.|[^"\\])*"|[^" \t#][^ \t]*)[ \t]+(.+)$/.exec(line)
    if (!match || line.includes('\0')) continue
    rules.push({ pattern: match[1], macro: MACRO.exec(match[1])?.[1], fields: match[2].trim().split(/[ \t]+/) })
  }
  return rules
}

function fileInfo(path, inspect) {
  return inspect(path).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
}

async function regularAttributes(path, signal) {
  const info = await fileInfo(path, lstat)
  return info?.isFile() ? readFile(path, { encoding: 'utf8', signal }) : ''
}

// Only root-level files may define macros. A new worktree has no files yet.
async function projectMacros(cwd, tree, signal) {
  const info = (await git(cwd, ['rev-parse', '--git-path', 'info/attributes'], signal)).trim()
  let root
  if (!tree) root = await regularAttributes(join(cwd, '.gitattributes'), signal)
  else if (/^100\d+ blob /.test(await git(cwd, ['ls-tree', tree, '--', '.gitattributes'], signal))) {
    root = await git(cwd, ['show', '--no-textconv', '--no-ext-diff', tree + ':.gitattributes'], signal)
  }
  const local = await regularAttributes(resolve(cwd, info), signal)
  return attributeRules((root ?? '') + '\n' + local).filter(rule => rule.macro)
}

// Only the project can supply unmodified macro bodies. Follow references to
// find extra effects to mask at the invocation, without applying a blanket
// !ident (which would also unset a project's own ident macro on other paths).
function extraEffects(fields, combinedMacroFields) {
  const effects = new Set()
  const seen = new Set()
  const pending = [...fields]
  while (pending.length) {
    const name = pending.pop()
    if (seen.has(name)) continue
    seen.add(name)
    if (name === 'binary') {
      effects.add('!merge')
      effects.add('!diff')
    }
    for (const field of combinedMacroFields.get(name) ?? []) {
      const match = FIELD.exec(field)
      if (match && !match[1] && NON_TEXT.has(match[2])) effects.add('!' + match[2])
      if (combinedMacroFields.has(field) || field === 'binary') pending.push(field)
    }
  }
  return effects
}

const ATTRIBUTE_BUFFER = 64 * 1024 * 1024

// When e.g. ident is itself a macro, renaming it would lose !ident, while
// enabling it would expand $Id$. Resolve only the three text attributes for
// these exceptional rules, using the result of the merge rather than one side.
async function resolvedText(cwd, file, { tree, incoming, paths }, signal) {
  const list = ['ls-files', '-z', '--cached']
  const query = ['-c', 'core.attributesFile=' + file, 'check-attr', '-z', '--stdin', 'text', 'eol', 'crlf']
  const source = incoming
    ? (await git(cwd, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', incoming], signal)).trim()
    : tree
  if (source) {
    list.push('--with-tree=' + source)
    query.push('--source=' + source)
  }
  const input = paths ? paths.join('\0') + '\0' : await git(cwd, list, signal, ATTRIBUTE_BUFFER)
  if (!input) return []
  const records = (await git(cwd, query, signal, ATTRIBUTE_BUFFER, input)).split('\0')
  const rules = new Map()
  for (let i = 0; i + 2 < records.length; i += 3) {
    const [path, name, value] = records.slice(i, i + 3)
    if (value === 'unspecified') continue
    if (!rules.has(path)) rules.set(path, [])
    rules.get(path).push(value === 'set' ? name : value === 'unset' ? '-' + name : name + '=' + value)
  }
  return Array.from(rules, ([path, fields]) => {
    const pattern = JSON.stringify('/' + path.replace(/[\\*?[\]]/g, '\\$&'))
    return [pattern, ...fields].join(' ')
  })
}

async function lineEndingAttributes(cwd, file, context, signal) {
  const user = attributeRules(await readFile(file, { encoding: 'utf8', signal }))
  if (!user.length) return ''
  const local = await projectMacros(cwd, context.tree, signal)
  // Either side can supply a macro at merge time. Only collect possible
  // effects here. Never copy one side's file patterns over the other.
  const incoming = context.incoming ? await projectMacros(cwd, context.incoming, signal) : []
  const combinedMacroFields = new Map()
  for (const { macro, fields } of [...local, ...incoming]) {
    if (!combinedMacroFields.has(macro)) combinedMacroFields.set(macro, [])
    combinedMacroFields.get(macro).push(...fields)
  }
  const effectiveDefinitions = new Map()
  for (const { macro, fields } of [...user, ...incoming, ...local]) {
    if (macro) effectiveDefinitions.set(macro, fields)
  }
  const collision = Array.from(effectiveDefinitions.keys()).some(name => NON_TEXT.has(name))
  const prefix = 'eol-' + randomUUID() + '-'
  const rules = []

  // Preserve original names for Git's !macro and valued overrides. A user
  // reference named ident must carry only its text meaning, not expand $Id$.
  function textFields(fields) {
    const safe = []
    for (const field of fields) {
      const match = FIELD.exec(field)
      if (!match) continue
      const [, state, name, value] = match
      if (NON_TEXT.has(name)) {
        if (effectiveDefinitions.has(name)) safe.push(state + prefix + name + (value ?? ''))
      } else if (TEXT_FIELD.test(name) || name === 'binary' || effectiveDefinitions.has(name)) safe.push(field)
    }
    return [...safe, ...extraEffects(safe, combinedMacroFields)]
  }
  for (const [name, fields] of effectiveDefinitions) {
    if (NON_TEXT.has(name)) rules.push(['[attr]' + prefix + name, ...textFields(fields)].join(' '))
  }
  for (const { pattern, macro, fields } of user) {
    if (collision && !macro) continue
    const safe = textFields(fields)
    if (safe.length || macro) rules.push([pattern, ...safe].join(' '))
  }
  if (collision) {
    const paths = await resolvedText(cwd, file, context, signal)
    return [...rules, ...paths, '* ' + Array.from(NON_TEXT, name => '!' + name).join(' ')].join('\n')
  }
  return rules.join('\n')
}

export async function checkoutGit(cwd, args, signal, context = {}) {
  const worktree = context.worktree ?? cwd
  const { options, file } = await checkoutRules(worktree, signal)
  const info = file && await fileInfo(file, stat)
  const attributes = info?.isFile() && await lineEndingAttributes(worktree, file, context, signal)
  if (!attributes) return git(cwd, [...options, ...args], signal)
  const path = join(tmpdir(), 'engineering-eol-' + randomUUID())
  await writeFile(path, attributes + '\n', { flag: 'wx', mode: 0o600 })
  try {
    return await git(cwd, [...options, '-c', 'core.attributesFile=' + path, ...args], signal)
  } finally {
    await unlink(path)
  }
}
