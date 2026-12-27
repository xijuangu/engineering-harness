import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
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

const ATTRIBUTE_BUFFER = 64 * 1024 * 1024
const ATTRIBUTE_BATCH_SIZE = 4096
const ATTRIBUTE_GUARD = '!filter !ident !working-tree-encoding !diff !merge !whitespace !conflict-marker-size'

// A project can invoke a user macro after its own default. A path rule in the
// lower-priority user file cannot replace that definition. Guard each macro
// itself, since it may also expand another macro at the project's priority.
async function userMacros(file, signal) {
  const text = await readFile(file, { encoding: 'utf8', signal })
  return text.replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter(line => /^[ \t]*\[attr\][\w.][\w.-]*(?:[ \t]|$)/.test(line) && !line.includes('\0'))
    .map(line => line + ' ' + ATTRIBUTE_GUARD)
}

function attributePattern(path) {
  // A file name must not become a glob or match another directory's copy.
  return JSON.stringify('/' + path.replace(/[\\*?[\]]/g, '\\$&'))
}

async function lineEndingAttributes(cwd, file, { tree, paths }, signal) {
  const list = ['ls-files', '-z', '--cached']
  const query = ['-c', 'core.attributesFile=' + file, 'check-attr', '-z', '--stdin', 'text', 'eol', 'crlf']
  if (tree) {
    // A fresh worktree has no index yet, and a merge can bring in new files.
    list.push('--with-tree=' + tree)
    query.push('--source=' + tree)
  }
  const files = paths ?? (await git(cwd, list, signal, ATTRIBUTE_BUFFER)).split('\0').filter(Boolean)
  const rules = await userMacros(file, signal)
  for (let start = 0; start < files.length; start += ATTRIBUTE_BATCH_SIZE) {
    const input = files.slice(start, start + ATTRIBUTE_BATCH_SIZE).join('\0') + '\0'
    const records = (await git(cwd, query, signal, ATTRIBUTE_BUFFER, input)).split('\0')
    const byPath = new Map()
    for (let i = 0; i + 2 < records.length; i += 3) {
      const [path, name, value] = records.slice(i, i + 3)
      if (value === 'unspecified') continue
      if (!byPath.has(path)) byPath.set(path, [])
      const field = value === 'set' ? name : value === 'unset' ? '-' + name : name + '=' + value
      byPath.get(path).push(field)
    }
    for (const [path, fields] of byPath) {
      rules.push([attributePattern(path), ...fields, ATTRIBUTE_GUARD].join(' '))
    }
  }
  return rules.join('\n')
}

export async function checkoutGit(cwd, args, signal, context = {}) {
  const worktree = context.worktree ?? cwd
  const { options, file } = await checkoutRules(worktree, signal)
  const info = file && await stat(file).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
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
