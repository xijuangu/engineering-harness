import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DS_BOT = join(ROOT, 'ds-bot')
const PACKAGE_NAME = JSON.parse(readFileSync(join(DS_BOT, 'package.json'), 'utf8')).name
const HARNESS_RESOLVE = join(DS_BOT, 'test', 'harness-resolve.mjs')
const DSH_BIN = join(DS_BOT, 'dev', 'harness', 'node_modules', '.bin', 'dsh')

function usage() {
  console.log(`Usage: ./start-web.sh [options] [repo-path]

Options:
  --repo <path>          Optional initial Git repository path to register
  --worktrees <path>     Optional external worktrees root for --repo
  --skills <path>        Optional additional Matt Skills checkout (or $MATT_SKILLS_DIR)
  --home <path>          Engineering Harness DSH_HOME path (default: ./.dsh-home)
  --patch <path>         Optional additional DSH patch file
  --host <host>          Listen host (default: 127.0.0.1 or $DSH_HOST)
  --port <port>          Listen port (default: 3080 or $DSH_PORT)
  --no-open              Do not auto-open browser
  --prepare-only         Prepare isolated home and skills without starting DSH Web
  --doctor              Check the selected home with the installed DSH version
  -h, --help             Show this help`)
}

function parseArgs(argv) {
  const opts = {
    repo: undefined,
    worktrees: undefined,
    skills: process.env.MATT_SKILLS_DIR || undefined,
    home: join(ROOT, '.dsh-home'),
    patch: process.env.DSH_PATCH || undefined,
    host: process.env.DSH_HOST || '127.0.0.1',
    port: process.env.DSH_PORT || '3080',
    openBrowser: true,
    prepareOnly: false,
    doctor: false,
  }
  const rest = [...argv]
  while (rest.length > 0) {
    const arg = rest.shift()
    const takeValue = (flag) => {
      if (rest.length === 0) throw new Error(`Missing value for ${flag}`)
      return rest.shift()
    }
    if (arg === '-h' || arg === '--help') { usage(); process.exit(0) }
    else if (arg === '--prepare-only') opts.prepareOnly = true
    else if (arg === '--doctor') opts.doctor = true
    else if (arg === '--no-open') opts.openBrowser = false
    else if (arg === '--repo') opts.repo = takeValue(arg)
    else if (arg === '--worktrees') opts.worktrees = takeValue(arg)
    else if (arg === '--skills') opts.skills = takeValue(arg)
    else if (arg === '--home') opts.home = takeValue(arg)
    else if (arg === '--patch') opts.patch = takeValue(arg)
    else if (arg === '--host') opts.host = takeValue(arg)
    else if (arg === '--port') opts.port = takeValue(arg)
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
    else if (!opts.repo) opts.repo = arg
    else throw new Error(`Unexpected positional argument: ${arg}`)
  }
  return opts
}

function ensureSymlink(target, linkPath) {
  let existing
  try { existing = lstatSync(linkPath) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing) {
    if (!existing.isSymbolicLink()) return false
    rmSync(linkPath, { recursive: true, force: true })
  }
  symlinkSync(target, linkPath, 'dir')
  return true
}

function syncSkills(skillsSource, skillsDest) {
  const skillsRoot = join(skillsSource, 'skills')
  if (!existsSync(skillsRoot)) {
    throw new Error(`Matt Skills directory missing expected skills/ subfolder: ${skillsSource}`)
  }
  mkdirSync(skillsDest, { recursive: true })
  let count = 0
  for (const category of ['engineering', 'productivity']) {
    const dir = join(skillsRoot, category)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const candidate = join(dir, entry.name)
      if (!existsSync(join(candidate, 'SKILL.md'))) continue
      ensureSymlink(candidate, join(skillsDest, entry.name))
      count += 1
    }
  }
  if (count === 0) throw new Error(`No SKILL.md directories found under ${skillsRoot}`)
  return count
}

function checkPrerequisites() {
  if (!existsSync(join(DS_BOT, 'client.js'))) {
    throw new Error(`DS-Bot client bundle not built (${join(DS_BOT, 'client.js')}). Run npm run build in ds-bot first.`)
  }
  if (!existsSync(DSH_BIN)) {
    throw new Error(`DSH harness binary not found at ${DSH_BIN}. Run npm run harness in ds-bot first.`)
  }
}

function prepareProfile(home) {
  const profileDir = join(home, 'profiles', 'web')
  const path = join(profileDir, 'package.json')
  const manifest = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : { name: 'dsh-profile-web', private: true }
  const dependencies = manifest.dependencies ??= {}
  const profile = (manifest.dsh ??= {}).profile ??= {}
  const bundles = profile.bundles ??= ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  const source = `file:${DS_BOT}`
  const legacyPackages = ['ds-bot', 'dsh-bot']
  if (legacyPackages.some(name => name in dependencies || bundles.includes(name)) ||
    (dependencies[PACKAGE_NAME] !== undefined && dependencies[PACKAGE_NAME] !== source)) {
    throw new Error('This home uses a different Bot package. Choose a separate --home for this source checkout.')
  }

  const nodeModules = join(profileDir, 'node_modules')
  const installed = join(nodeModules, PACKAGE_NAME)
  mkdirSync(nodeModules, { recursive: true })
  if (lstatSync(installed, { throwIfNoEntry: false }) === undefined) {
    symlinkSync(DS_BOT, installed, 'dir')
  } else if (!existsSync(installed) || realpathSync(installed) !== realpathSync(DS_BOT)) {
    throw new Error('This home uses a different Bot package. Choose a separate --home for this source checkout.')
  }

  dependencies[PACKAGE_NAME] = source
  if (!bundles.includes(PACKAGE_NAME)) bundles.push(PACKAGE_NAME)
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

function initialProject(repo, worktrees) {
  if (!repo) return null
  return {
    repo: realpathSync(resolve(repo)),
    ...(worktrees ? { worktrees: resolve(worktrees) } : {}),
  }
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 9)) {
  console.error(`Node.js 24.9 or later is required (found ${process.versions.node}).`)
  process.exit(1)
}

const opts = parseArgs(process.argv.slice(2))
const home = resolve(opts.home)
checkPrerequisites()
if (opts.doctor) {
  const result = spawnSync(process.execPath, ['--import', HARNESS_RESOLVE, join(DS_BOT, 'bin', 'ds-bot-doctor.mjs'), 'doctor'], {
    env: { ...process.env, DSH_HOME: home, DSH_BIN },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exit(result.status ?? 2)
}
mkdirSync(home, { recursive: true })
const canonicalHome = realpathSync(home)
const agentsHome = join(canonicalHome, 'agents')
const skillsSource = opts.skills === undefined ? null : realpathSync(resolve(opts.skills))

prepareProfile(canonicalHome)
const skillsCount = skillsSource === null ? 0 : syncSkills(skillsSource, join(canonicalHome, 'skills'))

const initial = initialProject(opts.repo, opts.worktrees)
const patchPath = opts.patch ? resolve(opts.patch) : null

if (opts.prepareOnly) {
  console.log(JSON.stringify({
    home: canonicalHome,
    agentsHome,
    skillsSource,
    skillsCount,
    repo: initial?.repo ?? null,
    initialProject: initial,
    patch: patchPath,
    host: opts.host,
    port: String(opts.port),
  }))
  process.exit(0)
}

const args = [
  '--import', HARNESS_RESOLVE,
  DSH_BIN,
  '--profile', 'web',
  ...(patchPath ? ['--patch', patchPath] : []),
  ...(!opts.openBrowser ? ['--no-open'] : []),
  '--host', opts.host,
  '--port', String(opts.port),
]

const child = spawn(process.execPath, args, {
  cwd: canonicalHome,
  stdio: 'inherit',
  env: {
    ...process.env,
    DSH_HOME: canonicalHome,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    DS_BOT_INITIAL_ENGINEERING_PROJECT: initial === null ? '' : JSON.stringify(initial),
  },
})

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (child.exitCode === null) child.kill(sig)
  })
}

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
