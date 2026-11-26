// Short real-Web smoke for the Implementer run budget: one Ticket ends at its
// budget with preserved verification, and one healthy Ticket collects a real
// background command result before delivery. Usage:
//   node dev/engineering-budget-smoke.mjs /path/to/Matt-Skills [evidence-dir] \
//     [--launcher /path/to/scripts/launch-web.mjs] [--timeout-budget 5000] [--healthy-budget 30000]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { modelsFor } from '../src/client/agent-routes.js'
import { beforeSource, beforeTests, budget, example, fixedSource, sampleStandards } from './engineering-fixture.mjs'

const { values: { launcher: launcherArg, 'timeout-budget': timeoutBudget, 'healthy-budget': healthyBudget, delay: mockDelay }, positionals: [skillsArg, evidenceArg] } = parseArgs({
  options: {
    launcher: { type: 'string' },
    'timeout-budget': { type: 'string', default: '8000' },
    'healthy-budget': { type: 'string', default: '40000' },
    delay: { type: 'string', default: '300' },
  },
  allowPositionals: true,
})
if (!skillsArg) throw new Error('Usage: node dev/engineering-budget-smoke.mjs /path/to/Matt-Skills [evidence-directory]')
const plugin = resolve(import.meta.dirname, '..')
const launcherScript = await realpath(launcherArg ?? resolve(plugin, '../../scripts/launch-web.mjs'))
const skills = await realpath(skillsArg)
const output = evidenceArg && resolve(evidenceArg)
const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ds-bot-budget-smoke-')))
const home = join(sandbox, 'dsh')
const repo = join(sandbox, 'fixture')
const mockLog = join(home, 'model.jsonl')
const children = []
let mockUrl
let launchScript
const processGroups = process.platform !== 'win32'
const harness = process.env.DSH_HARNESS ?? join(plugin, 'dev', 'harness')
const harnessModules = join(plugin, 'dev', 'harness', 'node_modules')
const addedHarnessLink = !existsSync(harnessModules)

async function eventually(label, predicate, timeout = 60_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const found = await predicate()
    if (found) return found
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const exited = child => child.exitCode !== null || child.signalCode !== null

async function start(executable, args, env, ready) {
  const child = spawn(executable, args, {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'], detached: processGroups,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1', ...env },
  })
  children.push(child)
  let log = ''
  let failure
  child.on('error', error => { failure = error })
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', text => { log = (log + text).slice(-12_000) })
  }
  try {
    const url = await eventually('loopback launch', () => {
      if (failure) throw failure
      if (exited(child)) throw new Error(`Child exited with ${child.exitCode ?? child.signalCode}`)
      return ready.exec(log)?.[1]
    })
    return { child, url, log: () => log.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]') }
  } catch (error) {
    throw new Error(`${error.message}\n${log.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]')}`, { cause: error })
  }
}

function signalProcess(child, signal) {
  if (!child.pid || exited(child)) return
  if (!processGroups) {
    child.kill(signal)
    return
  }
  try { process.kill(-child.pid, signal) } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function stop(child) {
  if (!child?.pid || exited(child)) return
  signalProcess(child, 'SIGTERM')
  try { await eventually('shutdown', () => exited(child), 8000) } catch {
    signalProcess(child, 'SIGKILL')
    await eventually('forced shutdown', () => exited(child), 3000)
  }
}

async function connect(url) {
  const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  assert.ok(cookie, 'Missing local DSH session cookie')
  return async (endpoint, payload = {}) => {
    const response = await fetch(new URL('/api/bot', url), { method: 'POST',
      headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ endpoint, payload }),
      signal: AbortSignal.timeout(10_000) })
    assert.ok(response.ok, `${endpoint} returned HTTP ${response.status}`)
    const body = await response.json()
    assert.equal(body.ok, true, `${endpoint}: ${body.error?.message ?? 'unknown error'}`)
    return body.value
  }
}

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const attemptOf = async id => (await json(join(home, 'bot', 'engineering', id, 'state.json'))).attempts.at(-1)
const git = (cwd, ...args) => new Promise((resolvePromise, reject) => {
  const child = spawn('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', text => { out += text })
  child.stderr.setEncoding('utf8').on('data', text => { err += text })
  child.on('error', reject)
  child.on('close', code => code === 0 ? resolvePromise(out.trim()) : reject(new Error(err || `git ${args.join(' ')} exited ${code}`)))
})

async function boot(patch) {
  const webArgs = [launchScript, '--home', home, '--skills', skills, '--repo', repo, '--patch', patch,
    '--no-open', '--host', '127.0.0.1', '--port', '0']
  const web = await start(process.execPath, webArgs,
    { DEEPSEEK_BASE_URL: mockUrl, DEEPSEEK_API_KEY: 'mock-key', DSH_NODE: process.execPath, DSH_PATCH: '' },
    /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)\s/)
  const api = await connect(web.url)
  await eventually('the Bot API to mount', async () => {
    try { await api('state'); return true } catch { return false }
  }, 30_000).catch(error => { throw new Error(`${error.message}\n${web.log()}`) })
  const initial = await api('state')
  const [main] = (await json(join(home, 'bot/state.json'))).mainBotIds
  const model = modelsFor(initial.models).find(entry => entry.ref.endsWith('/deepseek-flash'))
  assert.ok(main && model)
  await api('update-bot', { id: main, model: model.ref, workDir: repo })
  return { web, api, main, model }
}

async function main() {
  await mkdir(home)
  await mkdir(repo)
  await writeFile(join(repo, example.source), beforeSource)
  await writeFile(join(repo, example.tests), beforeTests)
  await writeFile(join(repo, 'issue-number.test.mjs'), `import assert from 'node:assert/strict'
import test from 'node:test'
import { formatIssueCode } from './${example.source}'

test('supports valid issue numbers', () => {
  assert.equal(formatIssueCode('SRE', 42), 'SRE-42')
})
`)
  await writeFile(join(repo, 'CODING_STANDARDS.md'), sampleStandards)
  await git(repo, 'init', '-q')
  await git(repo, 'add', '.')
  await git(repo, '-c', 'user.name=Demo Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Add the demo issue code formatter')
  const base = await git(repo, 'rev-parse', 'HEAD')
  const branch = await git(repo, 'symbolic-ref', '--short', 'HEAD')

  if (!existsSync(join(harness, 'node_modules', '.bin', 'dsh'))) throw new Error(`Missing DSH harness at ${harness}`)
  if (addedHarnessLink) await symlink(join(harness, 'node_modules'), harnessModules, 'dir')

  const launch = join(sandbox, 'launch')
  await mkdir(join(launch, 'scripts'), { recursive: true })
  launchScript = join(launch, 'scripts', 'launch-web.mjs')
  await copyFile(launcherScript, launchScript)
  await symlink(resolve(plugin, '..'), join(launch, 'ds-bot-fork'), 'dir')
  const prepared = JSON.parse(await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [launchScript, '--prepare-only', '--home', home,
      '--skills', skills, '--repo', repo], { cwd: home })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', text => { out += text })
    child.stderr.setEncoding('utf8').on('data', text => { err += text })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolvePromise(out.trim()) : reject(new Error(err)))
  }))
  const loadedPlugin = await realpath(join(home, 'profiles', 'web', 'node_modules', 'ds-bot'))
  assert.equal(loadedPlugin, join(await realpath(resolve(plugin, '..')), 'ds-bot'))
  const loadedSha = await git(plugin, 'rev-parse', 'HEAD')
  assert.equal(prepared.repo, repo)

  const mkPatch = async (name, budgetMs) => {
    const path = join(sandbox, `${name}.patch.json`)
    await writeFile(path, JSON.stringify([{ id: 'bot', config: { engineering: {
      implementerBudgetMs: Number(budgetMs), implementerHeartbeatMs: 500,
    } } }]))
    return path
  }
  const timeoutPatch = await mkPatch('timeout', timeoutBudget)
  const healthyPatch = await mkPatch('healthy', healthyBudget)

  const mock = await start(process.execPath, [join(plugin, 'dev/mock-llm.mjs')], {
    MOCK_PORT: '0', MOCK_DELAY_MS: mockDelay, MOCK_LOG: mockLog, MOCK_ENGINEERING: '1', MOCK_LOG_TOOLS: '1',
  }, /ds-bot mock on (http:\/\/127\.0\.0\.1:\d+\/v1)\s/)
  mockUrl = mock.url

  const reply = (api, main, pattern) => eventually(`Main reply ${pattern}`, async () => {
    const items = (await api('chat', { botId: main })).items.filter(item => item.kind === 'bot')
    return items.some(item => pattern.test(item.text))
  })

  let timeoutAttempt
  {
    const { web, api, main } = await boot(timeoutPatch)
    await api('send', { sessionId: main, text: budget.start(budget.timeout.id) })
    timeoutAttempt = await eventually('timeout Ticket to settle', async () => {
      const attempt = await attemptOf(budget.timeout.id).catch(() => undefined)
      return attempt && attempt.status !== 'running' && attempt
    }, 60_000).catch(async error => {
      console.error('CHAT', JSON.stringify(await api('chat', { botId: main }), null, 2))
      console.error('MOCK', await readFile(mockLog, 'utf8').catch(() => 'no mock log'))
      throw error
    })
    await reply(api, main, new RegExp(`${budget.timeout.id} failed\\. Candidate pending`))
    await api('send', { sessionId: main, text: budget.status(budget.timeout.id) })
    await reply(api, main, /Engineering ticket receipt:.*"endReason":"timeout"/)
    assert.equal(timeoutAttempt.status, 'failed')
    assert.equal(timeoutAttempt.endReason, 'timeout')
    assert.equal(timeoutAttempt.candidate, undefined)
    assert.deepEqual(timeoutAttempt.reviews, {})
    assert.ok(timeoutAttempt.checks.commands >= 2, JSON.stringify(timeoutAttempt.checks))
    assert.ok(timeoutAttempt.checks.failedCommands >= 1, JSON.stringify(timeoutAttempt.checks))
    assert.match(timeoutAttempt.verification, /\[status: failed \(exit 1\)\]/)
    assert.match(timeoutAttempt.verification, /\[status: unknown \(background job [^\]]+\)\]/)
    assert.match(timeoutAttempt.error, new RegExp(`${timeoutBudget}ms run budget`))
    const status = await git(timeoutAttempt.worktree, 'status', '--porcelain')
    assert.ok(status.length > 0, 'The timed-out worktree keeps the uncommitted work')
    assert.equal(await git(repo, 'rev-parse', `refs/heads/${timeoutAttempt.branch}`), base)
    if (output) {
      const directory = join(output, 'timeout')
      await mkdir(directory, { recursive: true })
      for (const [name, path] of [
        ['state.json', join(home, 'bot', 'engineering', budget.timeout.id, 'state.json')],
        ['verification.md', join(home, 'bot', 'engineering', budget.timeout.id, 'attempt-1', 'verification.md')],
        ['implementer.md', join(home, 'bot', 'engineering', budget.timeout.id, 'attempt-1', 'implementer.md')],
      ]) await copyFile(path, join(directory, name))
      await writeFile(join(directory, 'worktree-status.txt'), `${status}\n`)
      await writeFile(join(directory, 'receipt.json'), `${JSON.stringify(await api('chat', { botId: main }), null, 2)}\n`)
    }
    await stop(web.child)
    console.log('PASS a real DSH Implementer ended at its budget with a failure reason, partial verification, and a resumable worktree')
  }

  let healthyAttempt
  {
    const { web, api, main } = await boot(healthyPatch)
    await api('send', { sessionId: main, text: budget.start(budget.healthy.id) })
    healthyAttempt = await eventually('healthy Ticket to settle', async () => {
      const attempt = await attemptOf(budget.healthy.id).catch(() => undefined)
      return attempt && attempt.status !== 'running' && attempt
    }, 90_000)
    await reply(api, main, new RegExp(`${budget.healthy.id} delivered`))
    assert.equal(healthyAttempt.status, 'delivered')
    assert.equal(healthyAttempt.endReason, 'completed')
    assert.ok(healthyAttempt.checks.commands >= 2, JSON.stringify(healthyAttempt.checks))
    assert.ok(healthyAttempt.checks.failedCommands >= 1, JSON.stringify(healthyAttempt.checks))
    assert.match(healthyAttempt.verification, /\[status: ok \(background job [^\]]+\)\]/)
    assert.doesNotMatch(healthyAttempt.verification, /\[status: unknown/)
    assert.deepEqual(Object.fromEntries(Object.entries(healthyAttempt.reviews).map(([axis, report]) => [axis, report.verdict])),
      { standards: 'pass', spec: 'pass' })
    assert.equal(await git(repo, 'show', `${healthyAttempt.candidate}:${example.source}`) + '\n', fixedSource)
    assert.equal(await git(healthyAttempt.worktree, 'status', '--porcelain'), '')
    if (output) {
      const directory = join(output, 'healthy')
      await mkdir(directory, { recursive: true })
      for (const [name, path] of [
        ['state.json', join(home, 'bot', 'engineering', budget.healthy.id, 'state.json')],
        ['verification.md', join(home, 'bot', 'engineering', budget.healthy.id, 'attempt-1', 'verification.md')],
        ['implementer.md', join(home, 'bot', 'engineering', budget.healthy.id, 'attempt-1', 'implementer.md')],
        ['candidate.diff', join(home, 'bot', 'engineering', budget.healthy.id, 'attempt-1', 'candidate.diff')],
      ]) await copyFile(path, join(directory, name))
      await writeFile(join(directory, 'receipt.json'), `${JSON.stringify(await api('chat', { botId: main }), null, 2)}\n`)
      const bundle = join(directory, 'candidates.bundle')
      await git(repo, 'bundle', 'create', bundle, `refs/heads/${branch}`, `refs/heads/${healthyAttempt.branch}`)
      await git(repo, 'bundle', 'verify', bundle)
    }
    await stop(web.child)
    console.log('PASS a real DSH Implementer stayed inside its budget, collected a background verification result, and delivered')
  }

  if (output) {
    await mkdir(output, { recursive: true })
    await writeFile(join(output, 'verification.json'), `${JSON.stringify({
      fork: { worktree: await realpath(resolve(plugin, '..')), sha: loadedSha, loadedPlugin },
      dsh: JSON.parse(await readFile(join(plugin, 'dev/harness/package.json'), 'utf8')).dependencies['@deepseek-ai/dsh'],
      node: process.version, base, repo, branch, mockDelayMs: Number(mockDelay),
      timeoutBudgetMs: Number(timeoutBudget), healthyBudgetMs: Number(healthyBudget),
      timeout: { status: timeoutAttempt.status, endReason: timeoutAttempt.endReason, checks: timeoutAttempt.checks,
        error: timeoutAttempt.error, worktree: timeoutAttempt.worktree, branch: timeoutAttempt.branch },
      healthy: { status: healthyAttempt.status, endReason: healthyAttempt.endReason, checks: healthyAttempt.checks,
        candidate: healthyAttempt.candidate, reviews: healthyAttempt.reviews, worktree: healthyAttempt.worktree },
    }, null, 2)}\n`)
    console.log(`Saved the budget evidence and verified Git bundle in ${output}`)
  }
}

let keepSandbox = false
try {
  await main()
} catch (error) {
  keepSandbox = true
  throw error
} finally {
  for (const child of children.reverse()) await stop(child)
  if (addedHarnessLink) await unlink(harnessModules).catch(() => {})
  if (keepSandbox) console.error(`Kept the failed smoke sandbox at ${sandbox}`)
  else await rm(sandbox, { recursive: true, force: true })
}
