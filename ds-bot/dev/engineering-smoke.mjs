import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { modelsFor } from '../src/client/agent-routes.js'
import { beforeSource, beforeTests, dialogue, example, fixedSource, interrupted, navigation, navigationSkills, sampleStandards } from './engineering-fixture.mjs'

const [skillsArg, evidenceArg] = process.argv.slice(2)
if (!skillsArg) throw new Error('Usage: node dev/engineering-smoke.mjs /path/to/Matt-Skills [new-evidence-directory]')
const skills = await realpath(skillsArg)
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()
const mattRevision = 'abeeaf95660ba9e8b7c753eb38f441ca707a8823'
assert.equal(git(skills, 'rev-parse', 'HEAD'), mattRevision, 'Expected the Matt Skills phase-one baseline')
const output = evidenceArg && resolve(evidenceArg)
const plugin = resolve(import.meta.dirname, '..')
const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ds-bot-engineering-')))
const home = join(sandbox, 'dsh')
const repo = join(sandbox, 'fixture')
const mockLog = join(home, 'model.jsonl')
const evidence = join(home, 'bot', 'engineering', example.id)
const interruptionEvidence = join(home, 'bot', 'engineering', interrupted.id)
const children = []

async function eventually(label, predicate, timeout = 40_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const found = await predicate()
    if (found) return found
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const exited = child => child.exitCode !== null || child.signalCode !== null

async function start(args, env, ready) {
  const child = spawn(process.execPath, args, {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1', ...env },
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
    return { child, url }
  } catch (error) {
    throw new Error(`${error.message}\n${log.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]')}`, { cause: error })
  }
}

async function stop(child) {
  if (!child.pid || exited(child)) return
  child.kill('SIGTERM')
  try { await eventually('shutdown', () => exited(child), 8000) } catch {
    child.kill('SIGKILL')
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

const loadJson = async path => JSON.parse(await readFile(path, 'utf8'))
const modelCalls = async () => (await readFile(mockLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
async function attempts(directory = evidence) {
  try { return (await loadJson(join(directory, 'state.json'))).attempts } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return []
  }
}

async function outcome(number, expected, directory = evidence) {
  const attempt = await eventually(`attempt ${number} to settle`, async () => {
    const found = (await attempts(directory))[number - 1]
    return found && found.status !== 'running' && found
  }, 120_000)
  if (attempt.status !== expected) {
    const reply = await readFile(join(directory, `attempt-${number}`, 'implementer.md'), 'utf8').catch(() => '')
    const trace = (await modelCalls()).slice(-14).map(call => {
      return { last: call.last?.slice(0, 130), taskTools: call.last?.startsWith('Engineering ') ? call.toolNames : undefined,
        out: call.out?.map(block => block.name ?? block.text?.slice(0, 100)) }
    })
    throw new Error(`Attempt ${number} ${attempt.status}; expected ${expected}. ${attempt.error ?? ''}\n${reply}${JSON.stringify(trace, null, 2)}`)
  }
  assert.deepEqual(attempt.checks, { baseline: 0, red: 1, green: 0 })
  return attempt
}

try {
  await mkdir(home)
  await mkdir(repo)
  await writeFile(join(repo, example.source), beforeSource)
  await writeFile(join(repo, example.tests), beforeTests)
  const companionTest = 'issue-number.test.mjs'
  await writeFile(join(repo, companionTest), `import assert from 'node:assert/strict'
import test from 'node:test'
import { formatIssueCode } from './${example.source}'

test('supports valid issue numbers', () => {
  assert.equal(formatIssueCode('SRE', 42), 'SRE-42')
})
`)
  await writeFile(join(repo, 'CODING_STANDARDS.md'), sampleStandards)
  git(repo, 'init', '-q')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Demo Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Add the demo issue code formatter')
  const base = git(repo, 'rev-parse', 'HEAD')

  const skillRoot = join(home, 'skills')
  await mkdir(skillRoot)
  for (const [category, names] of [
    ['engineering', ['grill-with-docs', 'domain-modeling', 'to-spec', 'to-tickets', 'tdd', 'code-review', 'retro',
      ...navigationSkills.explicit, ...navigationSkills.callable]],
    ['productivity', ['grilling', 'writing-for-agents']],
  ]) {
    for (const name of names) await symlink(join(skills, 'skills', category, name), join(skillRoot, name), 'dir')
  }

  const profile = join(home, 'profiles/web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await symlink(plugin, join(profile, 'node_modules/ds-bot'), 'dir')
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { 'ds-bot': `file:${plugin}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot'] } },
  }))
  const overlay = join(home, 'engineering.patch.yml')
  await writeFile(overlay, JSON.stringify([{ id: 'bot', config: { engineering: {
    repo, worktrees: join(sandbox, 'worktrees'), sourceFiles: [example.source], testFiles: [example.tests, companionTest],
  } } }]))
  const mock = await start([join(plugin, 'dev/mock-llm.mjs')], {
    MOCK_PORT: '0', MOCK_DELAY_MS: '170', MOCK_LOG: mockLog, MOCK_ENGINEERING: '1',
    MOCK_LOG_TOOLS: '1', MOCK_LOG_CHARS: '14000', MOCK_WATCH: example.privateContext,
  }, /ds-bot mock on (http:\/\/127\.0\.0\.1:\d+\/v1)\s/)
  const boot = () => start(['--import', join(plugin, 'test/harness-resolve.mjs'), join(plugin, 'dev/harness/node_modules/.bin/dsh'),
    '--profile', 'web', '--patch', overlay, '--no-open', '--host', '127.0.0.1', '--port', '0'],
  { DEEPSEEK_BASE_URL: mock.url, DEEPSEEK_API_KEY: 'mock-key' }, /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)\s/)
  let web = await boot()
  let api = await connect(web.url)
  const initial = await api('state')
  const [main] = (await loadJson(join(home, 'bot/state.json'))).mainBotIds
  const model = modelsFor(initial.models).find(entry => entry.ref.endsWith('/deepseek-flash'))
  assert.ok(model && main)
  const send = text => api('send', { sessionId: main, text })
  const chat = () => api('chat', { botId: main })
  const reply = pattern => eventually(`Main reply ${pattern}`, async () => {
    const items = (await chat()).items.filter(item => item.kind === 'bot')
    const error = items.find(item => /Navigation tool failed|Main engineering guidance is missing|An instruction was loaded from project evidence|Skill missing:/.test(item.text))
    if (error) throw new Error(error.text)
    return items.some(item => pattern.test(item.text))
  }).catch(async error => {
    const trace = (await modelCalls()).slice(-8).map(call => ({
      input: call.last?.slice(0, 280),
      output: call.out?.map(block => block.name ?? block.text?.slice(0, 240)),
    }))
    throw new Error(`${error.message}\n${JSON.stringify(trace, null, 2)}`, { cause: error })
  })

  await api('update-bot', { id: main, model: model.ref, workDir: repo })
  const navigationFolder = join(repo, '.scratch', navigation.effort)
  const navigationSpec = join(navigationFolder, 'spec.md')
  await mkdir(navigationFolder, { recursive: true })
  await writeFile(navigationSpec, navigation.draft)
  await send(navigation.ask)
  await reply(/规格待确认（接受字母和数字）。下一步确认范围/)
  await send(navigation.correct)
  await reply(/已更新规格为只接受字母。下一步确认修订版/)
  assert.equal(await readFile(navigationSpec, 'utf8'), navigation.revised)
  await send(navigation.ask)
  await reply(/规格待确认（只接受字母）。下一步确认范围/)
  await send(navigation.confirm)
  await reply(/已记录规格确认。下一步拆票/)
  await send(navigation.ask)
  await reply(/规格已确认（只接受字母）。下一步拆票/)
  assert.equal((await loadJson(join(home, 'bot/state.json'))).mainBotIds[0], main)
  assert.deepEqual(await attempts(), [])
  console.log('PASS Main read the project evidence, recorded a scope correction and changed its next step after approval')

  for (const name of navigationSkills.explicit) {
    await send(`/${name} Engineering skill check: ${name}`)
    await reply(new RegExp(`^Skill loaded: ${name}$`))
  }
  for (const name of navigationSkills.callable) {
    await send(`Engineering skill check: ${name}`)
    await reply(new RegExp(`^Skill loaded: ${name}$`))
  }
  console.log('PASS Main loaded the pinned workflow guide and all six phase-three Skills through their allowed entry points')

  await send(example.privateContext)
  await send(dialogue.propose)
  await reply(/验收可以从 formatIssueCode/)
  await send(dialogue.clarify)
  await reply(/请确认这个 Spec 和 Ticket 后再派活/)
  assert.deepEqual(await attempts(), [])
  await send(dialogue.start)
  await eventually('durable intake', async () => (await attempts()).length === 1)
  await send(dialogue.status)
  await reply(/Engineering ticket receipt:.*"status":"running"/)
  const first = await outcome(1, 'rework')
  await reply(/Engineering ticket issue-code rework/)
  assert.deepEqual(Object.fromEntries(Object.entries(first.reviews).map(([axis, report]) => [axis, report.verdict])), { standards: 'rework', spec: 'pass' })
  assert.match(first.reviews.standards.findings[0], /issue-code\.mjs:5.*const/)
  console.log('PASS Main Grill, approved Spec/Ticket and asynchronous progress in the same chat')
  console.log('PASS real baseline, assertion red and green; independent Standards Review requested changes')

  await send(dialogue.start)
  await reply(/Engineering ticket receipt:.*"attempt":1,"status":"rework"/)
  assert.equal((await attempts()).length, 1)
  await send(dialogue.rework)
  const second = await outcome(2, 'delivered')
  await reply(/Engineering ticket issue-code delivered/)
  assert.equal(second.reviews.standards.verdict, 'pass')
  assert.equal(second.reviews.spec.verdict, 'pass')
  const sessions = [...Object.values(first.sessions), ...Object.values(second.sessions)]
  assert.equal(new Set([main, ...sessions]).size, 7)
  assert.notEqual(second.worktree, first.worktree)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  assert.equal(git(repo, 'rev-parse', `${second.candidate}^`), base)
  assert.equal(`${git(repo, 'show', `${second.candidate}:${example.source}`)}\n`, fixedSource)
  assert.equal(await readFile(join(repo, example.source), 'utf8'), beforeSource)

  for (const name of ['baseline', 'red', 'green']) {
    assert.match(await readFile(join(evidence, 'attempt-2', `${name}.txt`), 'utf8'), /^ok 1 - supports valid issue numbers$/m)
  }
  const calls = await modelCalls()
  const taskCalls = calls.filter(call => /Engineering (Implementer|(?:standards|spec) Reviewer)\./.test(call.last))
  assert.equal(taskCalls.length, 6)
  assert.ok(taskCalls.every(call => !call.watchHit), 'A worker or reviewer received Main-only context')
  for (const run of [first, second]) {
    const pair = taskCalls.filter(call => call.last.includes(`Candidate ${run.candidate}`))
    const diff = git(repo, 'diff', `${base}...${run.candidate}`)
    assert.equal(pair.length, 2)
    assert.ok(pair.every(call => JSON.stringify(call.toolNames) === '["skill"]'))
    assert.ok(pair.every(call => call.last.includes(diff)))
    const standards = pair.find(call => call.last.includes('Engineering standards Reviewer.')).last
    const spec = pair.find(call => call.last.includes('Engineering spec Reviewer.')).last
    assert.ok(standards.includes(sampleStandards.trim()) && !standards.includes(example.spec))
    assert.ok(spec.includes(example.spec) && !spec.includes(sampleStandards.trim()))
  }
  console.log('PASS fresh rework and two isolated, read-only review Sessions over one pinned Git diff')

  const previousSession = (await chat()).sessionId
  await stop(web.child)
  web = await boot()
  api = await connect(web.url)
  await api('state')
  assert.equal((await chat()).sessionId, previousSession)
  await send(dialogue.status)
  await reply(/Engineering ticket receipt:.*"status":"delivered"/)
  await send(dialogue.retro)
  await reply(/Engineering ticket receipt:.*"retro":true/)
  assert.match(await readFile(join(evidence, 'retro.md'), 'utf8'), /prefer-const/)
  assert.equal((await attempts()).length, 2)
  console.log('PASS process restart retained Main, delivery evidence and Retro')

  const recoveryMessage = name => dialogue[name].replace(example.id, interrupted.id)
  await send(recoveryMessage('start'))
  await reply(/Engineering ticket receipt:.*"id":"issue-code-interrupted","attempt":1,"status":"running"/)
  const abandoned = await eventually('the live Implementer in the interruption fixture', async () => {
    const [attempt] = await attempts(interruptionEvidence)
    const invoked = (await modelCalls()).some(call => call.last?.startsWith('Engineering Implementer.') && call.last.includes(interrupted.note))
    return invoked && attempt?.status === 'running' && attempt.sessions.implementer && attempt
  })
  await send(recoveryMessage('rework'))
  await reply(/Engineering request failed:.*Attempt 1 is still running/)
  assert.equal((await attempts(interruptionEvidence)).length, 1)
  web.child.kill('SIGKILL')
  await eventually('hard stop of the test Host', () => exited(web.child))
  assert.equal((await attempts(interruptionEvidence))[0].status, 'running')

  web = await boot()
  api = await connect(web.url)
  await api('state')
  assert.equal((await chat()).sessionId, previousSession)
  await send(recoveryMessage('status'))
  await reply(/Engineering ticket receipt:.*"id":"issue-code-interrupted","attempt":1,"status":"interrupted"/)
  assert.equal((await attempts(interruptionEvidence))[0].status, 'interrupted')
  await send(recoveryMessage('rework'))
  const recovered = await outcome(2, 'delivered', interruptionEvidence)
  await reply(/Engineering ticket issue-code-interrupted delivered/)
  assert.notEqual(recovered.worktree, abandoned.worktree)
  assert.notEqual(recovered.sessions.implementer, abandoned.sessions.implementer)
  console.log('PASS running rework was refused and a fresh run delivered after a hard stop')

  if (output) {
    await mkdir(output)
    for (const name of ['spec.md', 'ticket.md', 'retro.md']) await copyFile(join(evidence, name), join(output, name))
    for (const { number } of [first, second]) {
      const folder = `attempt-${number}`
      await mkdir(join(output, folder))
      for (const name of ['baseline.txt', 'red.txt', 'green.txt', 'candidate.diff', 'standards.md', 'spec.md']) {
        await copyFile(join(evidence, folder, name), join(output, folder, name))
      }
    }
    const result = { upstream: '5e9b7da8882da3b68d8a0624342708c2150a9156', dsh: '0.2.2-rc.1', mattRevision, node: process.version,
      base, ticket: example.id, mainStableAfterRestart: true, isolatedTaskSessions: sessions.length,
      attempts: [first, second].map(({ number, candidate, branch, checks, reviews, status }) => ({ number, candidate, branch, checks, reviews, status })) }
    await writeFile(join(output, 'verification.json'), `${JSON.stringify(result, null, 2)}\n`)
    const refs = [git(repo, 'symbolic-ref', 'HEAD'), ...[first, second].map(attempt => `refs/heads/${attempt.branch}`)]
    git(repo, 'bundle', 'create', join(output, 'candidates.bundle'), ...refs)
    git(repo, 'bundle', 'verify', join(output, 'candidates.bundle'))
    console.log(`Saved the test evidence and verified Git bundle in ${output}`)
  }
} finally {
  for (const child of children.reverse()) await stop(child)
  await rm(sandbox, { recursive: true, force: true })
}
