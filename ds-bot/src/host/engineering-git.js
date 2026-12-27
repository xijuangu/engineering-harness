import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const GIT_GUARDS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

export async function git(cwd, args, signal, maxBuffer = 512 * 1024) {
  const { stdout } = await execute('git', [...GIT_GUARDS, ...args], {
    cwd, signal, timeout: 20_000, maxBuffer,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1',
    },
  })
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

// A bare attribute can be a macro defined in the project's .gitattributes.
// Preserve its name and let Git apply definitions, overrides and !binary.
// Mask non-EOL effects when Git expands a project macro from a user rule.
const BLOCKED_ATTRIBUTES = ['filter', 'ident', 'working-tree-encoding', 'diff', 'merge', 'whitespace', 'conflict-marker-size']

function lineEndingAttributes(text) {
  const rules = []
  const prefix = 'eol-' + randomUUID() + '-'
  // A macro named "ident" must not also expand $Id$ in the user's files.
  const macroName = name => BLOCKED_ATTRIBUTES.includes(name) ? prefix + name : name
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^[ \t]*("(?:\\.|[^"\\])*"|[^" \t#][^ \t]*)[ \t]+(.+)$/.exec(line)
    if (!match) continue
    const pattern = match[1].replace(/^\[attr\]([\w.][\w.-]*)$/, (_, name) => '[attr]' + macroName(name))
    const fields = []
    for (const field of match[2].split(/[ \t]+/)) {
      if (/^(?:text|crlf|eol)=/.test(field)) fields.push(field)
      else if (/^[-!]?[\w.][\w.-]*$/.test(field)) fields.push(field.replace(/[\w.][\w.-]*$/, macroName))
    }
    if (fields.length) rules.push([pattern, ...fields].join(' '))
  }
  if (!rules.length) return ''
  rules.push('* !' + BLOCKED_ATTRIBUTES.join(' !'))
  return rules.join('\n')
}

export async function checkoutGit(cwd, args, signal, worktree = cwd) {
  const { options, file } = await checkoutRules(worktree, signal)
  const info = file && await stat(file).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
  const attributes = info?.isFile() && lineEndingAttributes(await readFile(file, { encoding: 'utf8', signal }))
  if (!attributes) return git(cwd, [...options, ...args], signal)
  const path = join(tmpdir(), 'engineering-eol-' + randomUUID())
  await writeFile(path, attributes + '\n', { flag: 'wx', mode: 0o600 })
  try {
    return await git(cwd, [...options, '-c', 'core.attributesFile=' + path, ...args], signal)
  } finally {
    await unlink(path)
  }
}
