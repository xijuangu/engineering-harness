import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { modelsFor } from '../src/client/agent-routes.js'
import { runContinuity } from './engineering-continuity.mjs'
import { adopted, beforeSource, beforeTests, dialogue, example, fixedSource, interrupted, navigation, navigationSkills, noStandardsCase, projectNavigation, recovered, sampleStandards, specialistRequest, specialistSkills } from './engineering-fixture.mjs'
import { noStandardsStart } from './engineering-mock.mjs'
import { batchCommands, finalReviewFinding, specFiles } from './engineering-spec-fixture.mjs'

const { values: { continuity, launcher: launcherArg, evidence: evidenceOption }, positionals: [skillsArg, evidenceArg] } = parseArgs({
  options: { continuity: { type: 'boolean' }, launcher: { type: 'string' }, evidence: { type: 'string' } },
  allowPositionals: true,
})
const launcher = launcherArg && await realpath(launcherArg)
const skills = skillsArg && await realpath(skillsArg)
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()
const destination = evidenceOption ?? evidenceArg
const output = destination && resolve(destination)
const plugin = resolve(import.meta.dirname, '..')
const packageName = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8')).name
const mattRevision = (await readFile(join(plugin, 'src/host/skills/matt/REVISION'), 'utf8')).trim()
const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ds-bot-engineering-')))
const home = join(sandbox, 'dsh')
const repo = join(sandbox, 'fixture')
const gates = join(sandbox, 'continuity-gates')
const mockLog = join(home, 'model.jsonl')
const evidence = join(home, 'bot', 'engineering', example.id)
const interruptionEvidence = join(home, 'bot', 'engineering', interrupted.id)
const recoveredEvidence = join(home, 'bot', 'engineering', recovered.id)
const adoptedEvidence = join(home, 'bot', 'engineering', adopted.id)
const batchEvidence = id => join(home, 'bot', 'engineering', '.specs', id)
const memberState = id => loadJson(join(home, 'bot', 'engineering', id, 'state.json'))
const children = []
const processGroups = process.platform !== 'win32'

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

async function start(executable, args, env, ready) {
  const child = spawn(executable, args, {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'], detached: processGroups,
    env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1', ...env },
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

function signalProcess(child, signal) {
  if (!child.pid || exited(child)) return
  if (!processGroups) {
    child.kill(signal)
    return
  }
  // The launcher owns the Web process, so a hard stop must reach both.
  try { process.kill(-child.pid, signal) } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function stop(child) {
  if (!child.pid || exited(child)) return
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
      signal: AbortSignal.timeout(30_000) }).catch(error => {
      throw new Error(`Local Web request failed for ${endpoint}: ${error.message}`, { cause: error })
    })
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

const loadRows = (loads, role) => loads.filter(load => load.role === role).map(({ name, result }) => [name, result])
const reviewerRows = loads => loads.filter(load => load.role === 'standards' || load.role === 'spec')
  .map(({ role, name, result }) => [role, name, result]).sort()

async function outcome(number, expected, directory = evidence, failedCommands = 1) {
  const attempt = await eventually(`attempt ${number} to settle`, async () => {
    const found = (await attempts(directory))[number - 1]
    return found && found.status !== 'running' && found
  }, 120_000)
  if (attempt.status !== expected) {
    const reply = await readFile(join(directory, `attempt-${number}`, 'implementer.md'), 'utf8').catch(() => '')
    const trace = (await modelCalls()).slice(-14).map(call => {
      return { last: call.last?.slice(0, 130), taskTools: /(?:^|\n)Engineering /.test(call.last) ? call.toolNames : undefined,
        out: call.out?.map(block => block.name ?? block.text?.slice(0, 100)) }
    })
    throw new Error(`Attempt ${number} ${attempt.status}; expected ${expected}. ${attempt.error ?? ''}\n${reply}${JSON.stringify(trace, null, 2)}`)
  }
  assert.equal(attempt.checks.commands, 2)
  assert.equal(attempt.checks.failedCommands, failedCommands, 'the TDD red command is real failed evidence')
  assert.deepEqual(loadRows(attempt.skills, 'implementer'), [['implement', 'loaded'], ['tdd', 'loaded']])
  assert.deepEqual(reviewerRows(attempt.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  for (const load of attempt.skills) assert.equal(load.session, attempt.sessions[load.role])
  return attempt
}

try {
  await mkdir(home)
  await mkdir(repo)
  await writeFile(join(repo, example.source), beforeSource)
  await writeFile(join(repo, example.tests), beforeTests)
  for (const [name, content] of Object.entries(specFiles)) await writeFile(join(repo, name), content)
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
  const targetBranch = git(repo, 'symbolic-ref', '--short', 'HEAD')

  if (!launcher && skills) {
    const skillRoot = join(home, 'skills')
    await mkdir(skillRoot)
    for (const [category, names] of [
      ['engineering', ['grill-with-docs', 'domain-modeling', 'tdd', 'implement', 'code-review', 'retro', ...navigationSkills]],
      ['productivity', ['grilling', 'writing-for-agents']],
    ]) {
      for (const name of names) await symlink(join(skills, 'skills', category, name), join(skillRoot, name), 'dir')
    }

  }
  if (!launcher) {
    const profile = join(home, 'profiles/web')
    await mkdir(join(profile, 'node_modules'), { recursive: true })
    await symlink(plugin, join(profile, 'node_modules', packageName), 'dir')
    await writeFile(join(profile, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web', private: true, dependencies: { [packageName]: `file:${plugin}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', packageName] } },
    }))
  }
  const overlay = join(home, 'engineering.patch.yml')
  const patches = continuity ? [
    { id: 'bot', config: { checkRatio: 0.45 } },
    { id: 'llm-deepseek', config: { models: [
      { id: 'deepseek-flash', contextWindow: 100_000, maxTokens: 8000, inputModalities: ['text', 'image'] },
      // DSH reserves compaction headroom on a model switch. Keep the Pro route large
      // enough for Main's live context while the Steward still uses the test check line.
      { id: 'deepseek-v4-pro', contextWindow: 128_000, maxTokens: 8000 },
    ] } },
  ] : []
  await mkdir(gates)
  if (continuity) await writeFile(overlay, JSON.stringify(patches))
  const mock = await start(process.execPath, [join(plugin, 'dev/mock-llm.mjs')], {
    MOCK_PORT: '0', MOCK_DELAY_MS: '170', MOCK_LOG: mockLog, MOCK_ENGINEERING: '1',
    MOCK_LOG_TOOLS: '1', MOCK_LOG_CHARS: '14000', MOCK_WATCH: example.privateContext,
    MOCK_ENGINEERING_GATES: gates,
  }, /ds-bot mock on (http:\/\/127\.0\.0\.1:\d+\/v1)\s/)
  const webArgs = [
    ...(patches.length ? ['--patch', overlay] : []), '--no-open', '--host', '127.0.0.1', '--port', '0',
  ]
  const boot = () => start(launcher ?? process.execPath, launcher
    ? ['--home', home, ...(skills ? ['--skills', skills] : []), ...webArgs]
    : ['--import', join(plugin, 'test/harness-resolve.mjs'), join(plugin, 'dev/harness/node_modules/.bin/dsh'), '--profile', 'web', ...webArgs],
  { DEEPSEEK_BASE_URL: mock.url, DEEPSEEK_API_KEY: 'mock-key', DSH_NODE: process.execPath, DSH_PATCH: '' },
  /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)\s/)
  let web = await boot()
  if (launcher) {
    const installed = await realpath(join(home, 'skills', 'codebase-design')).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    assert.equal(installed, skills ? join(skills, 'skills', 'engineering', 'codebase-design') : null)
    const loadedPlugin = await realpath(join(home, 'profiles', 'web', 'node_modules', packageName))
    assert.equal(loadedPlugin, await realpath(plugin), 'The launcher must load this worktree’s ds-bot')
    const loadedFork = git(loadedPlugin, 'rev-parse', 'HEAD')
    assert.equal(loadedFork, git(plugin, 'rev-parse', 'HEAD'), 'The loaded Fork must be the pinned candidate')
    console.log(`PASS direct launcher loaded the Fork candidate ${loadedFork}`)
  }
  let api = await connect(web.url)
  const initial = await api('state')
  const [main] = (await loadJson(join(home, 'bot/state.json'))).mainBotIds
  const model = modelsFor(initial.models).find(entry => entry.ref.endsWith('/deepseek-flash'))
  assert.ok(model && main)
  const initialEng = await api('engineering-state', { owner: main })
  assert.equal(initialEng.activeRepo, null)
  assert.deepEqual(initialEng.projects, [])

  const repoB = join(sandbox, 'fixture-no-standards')
  await mkdir(repoB)
  await writeFile(join(repoB, 'index.mjs'), 'export const ping = () => "ok"\n')
  await writeFile(join(repoB, 'index.test.mjs'), "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { ping } from './index.mjs'\ntest('ping', () => assert.equal(ping(), 'ok'))\n")
  git(repoB, 'init', '-q')
  git(repoB, 'add', '.')
  git(repoB, '-c', 'user.name=Demo Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Add secondary fixture without standards')

  const regB = await api('engineering-project-register', { owner: main, repo: repoB })
  assert.equal(regB.activeRepo, repoB)
  const regA = await api('engineering-project-register', { owner: main, repo })
  assert.equal(regA.activeRepo, repo)
  assert.equal(regA.projects.length, 2)
  assert.equal((await api('engineering-project-select', { owner: main, repo: repoB })).activeRepo, repoB)
  console.log('PASS zero-config boot and dynamic multi-project registration/switching')
  const send = text => api('send', { sessionId: main, text })
  const chat = () => api('chat', { botId: main })
  const receipts = async () => (await chat()).items
    .filter(item => item.kind === 'bot' && typeof item.text === 'string' && item.text.startsWith('Engineering ticket receipt:'))
    .map(item => item.text)
  const nextReceipt = async (label, matches) => {
    const before = (await receipts()).length
    const text = await eventually(label, async () => {
      const texts = await receipts()
      return texts.length > before && matches(texts.at(-1)) ? texts.at(-1) : undefined
    })
    return JSON.parse(text.slice('Engineering ticket receipt: '.length))
  }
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
  assert.equal((await api('engineering-state', { owner: main })).activeRepo, repo)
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

  for (const name of navigationSkills) {
    await send(`Engineering skill check: ${name}`)
    await reply(new RegExp(`^Skill loaded: ${name}$`))
  }
  await send(dialogue.plan)
  await reply(/先确认要保留哪些已有调用方/)
  console.log('PASS Chief discovered and loaded planning Skills without user slash commands')

  for (const [role, name] of Object.entries(specialistSkills)) {
    await send(specialistRequest(role))
    await reply(new RegExp(`^Specialist verified: ${role} using ${name}$`))
  }
  console.log('PASS Chief delegated to the four specialist Bots and each loaded its method and replied')

  const projectFolder = join(repo, '.scratch', 'main-scenarios')
  const projectNotes = join(projectFolder, 'notes.md')
  await mkdir(projectFolder, { recursive: true })
  await writeFile(projectNotes, projectNavigation.notes)
  await send(projectNavigation.confirm)
  await reply(/澄清已确认。下一步整理待确认的 Spec/)
  for (const [notes, expected] of [
    [projectNavigation.small, /下一步整理成一张可验收的 Ticket/],
    [projectNavigation.bug, /下一步建立可重复的诊断反馈/],
    [projectNavigation.decision, /下一步解决旧代号兼容的决策/],
  ]) {
    await writeFile(projectNotes, notes)
    await send(projectNavigation.ask)
    await reply(expected)
  }
  assert.deepEqual(await attempts(), [])
  console.log('PASS Main proposed the next step after Grill and took three distinct paths from the same question')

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
  assert.ok((await modelCalls()).some(call => /^\[Reply from Implementer(?: \d+)?\]/.test(call.last)
    && call.last.includes('"id":"issue-code","attempt":1,"status":"rework"')), 'the Implementer brings the rework back to Chief')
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
  const suggestion = 'Consider a worked example for mixed-case inputs.'
  assert.deepEqual(second.reviews.standards.suggestions, [suggestion])
  const sessions = [...Object.values(first.sessions), ...Object.values(second.sessions)]
  assert.equal(new Set([main, ...sessions]).size, 7)
  assert.notEqual(second.worktree, first.worktree)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  assert.equal(git(repo, 'rev-parse', `${second.candidate}^`), base)
  assert.equal(git(repo, 'show', '-s', '--format=%B', second.candidate),
    'Normalize issue codes\n\nKeep project codes consistent across mixed-case inputs.\n\nTicket: issue-code')
  assert.equal(`${git(repo, 'show', `${second.candidate}:${example.source}`)}\n`, fixedSource)
  assert.equal(`${git(repo, 'show', `${second.candidate}:${example.docFile}`)}\n`, example.docContent)
  assert.equal(await readFile(join(repo, example.source), 'utf8'), beforeSource)

  const verifyLog = await readFile(join(evidence, 'attempt-2', 'verification.md'), 'utf8')
  assert.match(verifyLog, /^Loaded Skill bodies: implement, tdd$/m)
  assert.doesNotMatch(verifyLog, /Skill calls without a loaded body/)
  assert.deepEqual(verifyLog.match(/\[status: [^\]]+\]$/gm), ['[status: failed (exit 1)]', '[status: ok]'])
  assert.match(verifyLog, /ERR_ASSERTION/)
  assert.match(verifyLog, /^✔ supports valid issue numbers\b/m)
  assert.match(verifyLog, /^ℹ fail 0$/m)
  const ticketDiff = await api('engineering-diff', { owner: main, kind: 'ticket', id: example.id })
  assert.equal(ticketDiff.sha, second.candidate)
  assert.equal(ticketDiff.diff, await readFile(join(evidence, 'attempt-2', 'candidate.diff'), 'utf8'))
  assert.match(ticketDiff.diff, /docs\/issue-code\.md/)
  const calls = await modelCalls()
  const taskCalls = calls.filter(call => /Engineering (Implementer|(?:standards|spec) Reviewer)\./.test(call.last))
  assert.equal(taskCalls.length, 6)
  assert.ok(taskCalls.some(call => call.last.includes('Engineering Implementer.')
    && call.last.includes(`git diff ${base}...${first.candidate}`)), 'the new Implementer can compare against the previous candidate')
  assert.ok(calls.some(call => /^\[Reply from Implementer(?: \d+)?\]/.test(call.last)
    && call.last.includes(suggestion)), 'the successful receipt carries optional advice back to Chief')
  assert.ok(taskCalls.every(call => !call.watchHit), 'A worker or reviewer received Main-only context')
  for (const run of [first, second]) {
    const pair = taskCalls.filter(call => call.last.includes(`Candidate ${run.candidate}`))
    const diff = git(repo, 'diff', `${base}...${run.candidate}`)
    assert.equal(pair.length, 2)
    assert.ok(pair.every(call => {
      const set = new Set(call.toolNames)
      return set.has('read') && set.has('skill') && [...set].every(name => ['read', 'glob', 'grep', 'skill'].includes(name))
    }))
    assert.ok(pair.every(call => call.last.includes(diff)))
    assert.ok(pair.every(call => call.last.includes('Pinned Verification Evidence')))
    const standards = pair.find(call => call.last.includes('Engineering standards Reviewer.')).last
    const spec = pair.find(call => call.last.includes('Engineering spec Reviewer.')).last
    assert.ok(standards.includes(sampleStandards.trim()) && standards.includes('Code-smell baseline') && !standards.includes(example.spec))
    assert.ok(spec.includes(example.spec) && !spec.includes(sampleStandards.trim()))
  }
  console.log('PASS fresh rework, unrestricted docs+code delivery, and read-only dual-axis review')

  // Switch Main to secondary repo (without CODING_STANDARDS.md) to verify fallback Standards review & project isolation.
  await api('update-bot', { id: main, workDir: repoB })
  assert.equal((await api('engineering-state', { owner: main })).activeRepo, repoB)
  const noStandardsDir = join(home, 'bot', 'engineering', noStandardsCase.id)
  const beforeRepoBCalls = (await modelCalls()).length
  await send(noStandardsStart)
  const fallbackAttempt = await eventually('no-standards ticket to settle', async () => {
    const [found] = await attempts(noStandardsDir)
    return found && found.status !== 'running' && found
  }, 60_000)
  assert.equal(fallbackAttempt.status, 'delivered')
  assert.deepEqual(loadRows(fallbackAttempt.skills, 'implementer'), [['tdd-not-installed', 'failed'], ['tdd', 'loaded']])
  assert.deepEqual(reviewerRows(fallbackAttempt.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  for (const load of fallbackAttempt.skills) assert.equal(load.session, fallbackAttempt.sessions[load.role])
  const fallbackVerifyLog = await readFile(join(noStandardsDir, 'attempt-1', 'verification.md'), 'utf8')
  assert.match(fallbackVerifyLog, /^Loaded Skill bodies: tdd$/m)
  assert.match(fallbackVerifyLog, /^Skill calls without a loaded body: tdd-not-installed$/m)
  const fallbackStandardsCall = (await modelCalls()).slice(beforeRepoBCalls)
    .find(call => call.last?.includes('Engineering standards Reviewer.') && call.last.includes(fallbackAttempt.candidate))
  assert.ok(fallbackStandardsCall?.last.includes('No repository standards file was found'))
  assert.ok(fallbackStandardsCall?.last.includes('Code-smell baseline'))
  const mergedB = await api('engineering-ticket-merge', { owner: main, repo: repoB, id: noStandardsCase.id, confirm: true, expectedCommit: fallbackAttempt.candidate })
  assert.ok(mergedB.merge?.mergeCommit)
  assert.equal(git(repoB, 'show', `HEAD:${noStandardsCase.file}`) + '\n', noStandardsCase.content)
  await api('update-bot', { id: main, workDir: repo })
  const stateAfterB = await api('engineering-state', { owner: main })
  assert.equal(stateAfterB.activeRepo, repo)
  assert.ok(stateAfterB.tickets.every(t => t.id !== noStandardsCase.id))
  console.log('PASS secondary repo ran with fallback Standards smell review, isolated state, and confirmed merge')

  await writeFile(projectNotes, projectNavigation.blocked)
  await send(projectNavigation.ask)
  await reply(/已有 Ticket 交付。项目下一步处理旧代号迁移策略/)
  const oldPart = (await chat()).sessionId
  await api('bot-new-part', { botId: main })
  await eventually('Main advanced to a fresh part', async () => (await chat()).sessionId !== oldPart)
  await writeFile(projectNotes, projectNavigation.afterHandoff)
  await send(projectNavigation.ask)
  await reply(/已有 Ticket 交付。项目下一步处理发布环境确认/)
  assert.equal((await loadJson(join(home, 'bot/state.json'))).mainBotIds[0], main)
  console.log('PASS Main distinguished Ticket delivery from a blocked project and reread changed evidence after handoff')

  const previousSession = (await chat()).sessionId
  await stop(web.child)
  web = await boot()
  api = await connect(web.url)
  await api('state')
  assert.equal((await chat()).sessionId, previousSession)
  await send(dialogue.status)
  await reply(/Engineering ticket receipt:.*"status":"delivered"/)
  const deliveredReceipt = (await chat()).items.map(item => item.text)
    .findLast(text => typeof text === 'string' && text.startsWith('Engineering ticket receipt:') && text.includes('"status":"delivered"'))
  assert.ok(deliveredReceipt, 'Main shows the delivered Ticket receipt')
  const receipt = JSON.parse(deliveredReceipt.slice('Engineering ticket receipt: '.length))
  assert.deepEqual(loadRows(receipt.skills, 'implementer'), [['implement', 'loaded'], ['tdd', 'loaded']])
  assert.deepEqual(reviewerRows(receipt.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  for (const load of receipt.skills) assert.equal(load.session, receipt.sessions[load.role])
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
    const invoked = (await modelCalls()).some(call => call.last?.includes('Engineering Implementer.') && call.last.includes(interrupted.note))
    return invoked && attempt?.status === 'running' && attempt.sessions.implementer && attempt
  })
  await send(batchCommands.overview)
  await reply(/Project receipt:.*"id":"issue-code-interrupted","attempt":1,"status":"running"/)
  await send(recoveryMessage('rework'))
  await reply(/Engineering request failed:.*Attempt 1 is still running/)
  await eventually('Chief to settle before the hard stop', async () => {
    const state = await api('state')
    return state.activity?.[main] === 'waiting' && Object.keys(state.partsRunning ?? {}).length === 0
  })
  assert.equal((await attempts(interruptionEvidence)).length, 1)
  // Chief may have handed off while reading the earlier receipts. Compare
  // the two sides of this restart and keep the earlier part accountable too.
  const beforeHardStop = (await chat()).sessionId
  signalProcess(web.child, 'SIGKILL')
  await eventually('hard stop of the test Host', () => exited(web.child))
  assert.equal((await attempts(interruptionEvidence))[0].status, 'running')

  web = await boot()
  api = await connect(web.url)
  await api('state')
  const afterHardStop = (await chat()).sessionId
  assert.equal(afterHardStop, beforeHardStop)
  const restartedTeam = await loadJson(join(home, 'bot/state.json'))
  assert.deepEqual(restartedTeam.mainBotIds, [main])
  const earlierParts = restartedTeam.bots[main].segments?.map(part => part.sessionId) ?? []
  assert.ok([afterHardStop, ...earlierParts].includes(previousSession), 'Chief kept the pre-handoff conversation')
  await send(batchCommands.overview)
  await reply(/工单 issue-code-interrupted 已中断，下一步确认返工。/)
  assert.equal((await attempts(interruptionEvidence))[0].status, 'interrupted')
  await send(recoveryMessage('status'))
  await reply(/Engineering ticket receipt:.*"id":"issue-code-interrupted","attempt":1,"status":"interrupted"/)
  assert.equal((await attempts(interruptionEvidence))[0].status, 'interrupted')
  await send(recoveryMessage('rework'))
  const restarted = await outcome(2, 'delivered', interruptionEvidence)
  await reply(/Engineering ticket issue-code-interrupted delivered/)
  assert.notEqual(restarted.worktree, abandoned.worktree)
  assert.notEqual(restarted.sessions.implementer, abandoned.sessions.implementer)
  console.log('PASS Main overview distinguished active and abandoned Ticket work around a hard stop')

  // Resume a retained worktree. Both reviewers are held at a gate, the project's
  // daily checkout moves, and each reviewer must still read the pinned candidate.
  await send(dialogue.start.replace(example.id, recovered.id))
  await reply(/Engineering ticket receipt:.*"id":"issue-code-recovered","attempt":1,"status":"running"/)
  const retained = await eventually('retained work in the recovered Ticket', async () => {
    const [attempt] = await attempts(recoveredEvidence)
    if (attempt?.status !== 'running' || !attempt.worktree) return undefined
    const content = await readFile(join(attempt.worktree, recovered.retainedFile), 'utf8').catch(() => '')
    return content.includes(recovered.marker) ? attempt : undefined
  }, 60_000)
  signalProcess(web.child, 'SIGKILL')
  await eventually('hard stop while the recovered Implementer runs', () => exited(web.child))
  web = await boot()
  api = await connect(web.url)
  await api('state')
  await send(batchCommands.overview)
  await reply(/工单 issue-code-recovered 已中断，下一步确认返工。/)
  assert.equal((await attempts(recoveredEvidence))[0].status, 'interrupted')
  const pausedBot = (await api('state')).bots.find(bot => bot.id === retained.bots.implementer)
  assert.equal(pausedBot.tasks.find(task => task.sessionId === retained.sessions.implementer)?.status, 'interrupted')
  await send(dialogue.resume)
  await reply(/Engineering ticket receipt:.*"id":"issue-code-recovered","attempt":2,"status":"running"/)
  const recoveredReview = await eventually('recovered candidate review', async () => {
    const attempt = (await attempts(recoveredEvidence))[1]
    return attempt?.stage === 'review' && attempt.sessions?.standards && attempt.sessions?.spec ? attempt : undefined
  }, 60_000)
  assert.equal(recoveredReview.worktree, retained.worktree)
  assert.equal(recoveredReview.continuation.sourceAttempt, 1)
  assert.notEqual(recoveredReview.runId, retained.runId)
  assert.equal(recoveredReview.bots.implementer, retained.bots.implementer)
  assert.equal(recoveredReview.sessions.implementer, retained.sessions.implementer, 'Resume must continue the interrupted Bot conversation')
  const taskOwner = (await api('state')).bots.find(bot => bot.id === retained.bots.implementer)
  const tasks = taskOwner.tasks.filter(task => task.id === recovered.id)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].attempt, 2)
  const replay = await api('engineering-task-page', { owner: main, sessionId: retained.sessions.implementer })
  assert.ok(replay.items.some(item => item.text?.includes('Continuing attempt 1')))
  assert.ok(replay.items.some(item => item.text?.includes(recovered.note) && !item.text.includes('Continuing attempt')))
  git(repo, 'switch', '-qc', 'recovered-daily')
  await writeFile(join(gates, `${recovered.id}-review`), 'go\n')
  const resumed = await outcome(2, 'delivered', recoveredEvidence)
  await reply(/Engineering ticket issue-code-recovered delivered/)
  assert.equal(resumed.candidate, recoveredReview.candidate)
  assert.match(git(repo, 'show', `${resumed.candidate}:${recovered.retainedFile}`), new RegExp(recovered.marker))
  assert.equal(new Set(Object.values(resumed.sessions)).size, 3)
  git(repo, 'switch', '-q', targetBranch)
  await send(dialogue.status.replace(example.id, recovered.id))
  await reply(new RegExp(`Engineering ticket receipt:.*"id":"issue-code-recovered".*"status":"delivered"`))
  const recoveredReceiptItem = (await chat()).items.filter(item => item.kind === 'bot'
    && item.text.includes('Engineering ticket receipt:') && item.text.includes('"id":"issue-code-recovered"')).at(-1)
  const recoveredReceipt = JSON.parse(recoveredReceiptItem.text.slice(recoveredReceiptItem.text.indexOf('{')))
  assert.equal(recoveredReceipt.candidate, resumed.candidate)
  assert.deepEqual(recoveredReceipt.sessions, resumed.sessions)
  assert.deepEqual(recoveredReceipt.history[1].sessions, resumed.sessions)
  assert.deepEqual(recoveredReceipt.history[0].sessions, retained.sessions)
  assert.deepEqual(recoveredReceipt.history[0].skills, (await attempts(recoveredEvidence))[0].skills)
  assert.deepEqual(recoveredReceipt.history[1].skills, resumed.skills)
  console.log('PASS Main resumed the same Bot Session and worktree after a hard stop, and both reviewers saw the pinned candidate')

  // A manually finished local commit is adopted by its full SHA and reviewed.
  await send(dialogue.start.replace(example.id, adopted.id))
  await reply(/Engineering ticket receipt:.*"id":"issue-code-adopted","attempt":1,"status":"running"/)
  const stopped = await eventually('the adopted Ticket first attempt to settle', async () => {
    const [attempt] = await attempts(adoptedEvidence)
    return attempt && attempt.status !== 'running' ? attempt : undefined
  }, 60_000)
  assert.equal(stopped.status, 'failed')
  git(repo, 'switch', '-qc', adopted.branch, base)
  await mkdir(join(repo, 'docs'), { recursive: true })
  await writeFile(join(repo, adopted.file), adopted.content)
  git(repo, 'add', adopted.file)
  git(repo, '-c', 'user.name=Chief', '-c', 'user.email=chief@local.invalid', 'commit', '-qm', 'Finish the issue code Ticket by hand')
  const manual = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'switch', '-q', targetBranch)
  await send(`${dialogue.adopt}${manual} 到 ${adopted.id}。`)
  await reply(/Engineering ticket receipt:.*"id":"issue-code-adopted","attempt":2,"status":"running"/)
  const adoptedReview = await eventually('adopted candidate review', async () => {
    const attempt = (await attempts(adoptedEvidence))[1]
    return attempt?.stage === 'review' && attempt.sessions?.standards && attempt.sessions?.spec ? attempt : undefined
  }, 60_000)
  assert.equal(adoptedReview.candidate, manual)
  git(repo, 'switch', '-qc', 'adopted-daily')
  await writeFile(join(gates, `${adopted.id}-review`), 'go\n')
  const adoptedSettled = await eventually('adopted Ticket to deliver', async () => {
    const attempt = (await attempts(adoptedEvidence))[1]
    return attempt?.status === 'delivered' ? attempt : undefined
  }, 120_000)
  await reply(/Engineering ticket issue-code-adopted delivered/)
  assert.equal(adoptedSettled.candidate, manual)
  assert.equal(adoptedSettled.adopt.commit, manual)
  assert.equal(adoptedSettled.checks.commands, 1)
  assert.equal(adoptedSettled.checks.failedCommands, 0)
  assert.deepEqual(reviewerRows(adoptedSettled.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  assert.deepEqual(loadRows(adoptedSettled.skills, 'verifier'), [['verify-candidate', 'loaded']])
  for (const load of adoptedSettled.skills) assert.equal(load.session, adoptedSettled.sessions[load.role])
  assert.match(git(repo, 'show', `${manual}:${adopted.file}`), new RegExp(adopted.marker))
  assert.equal(new Set(Object.values(adoptedSettled.sessions)).size, 3)
  git(repo, 'switch', '-q', targetBranch)
  await send(dialogue.status.replace(example.id, adopted.id))
  await reply(new RegExp(`Engineering ticket receipt:.*"id":"issue-code-adopted".*"status":"delivered"`))
  const adoptedReceiptItem = (await chat()).items.filter(item => item.kind === 'bot'
    && item.text.includes('Engineering ticket receipt:') && item.text.includes('"id":"issue-code-adopted"')).at(-1)
  const adoptedReceipt = JSON.parse(adoptedReceiptItem.text.slice(adoptedReceiptItem.text.indexOf('{')))
  assert.equal(adoptedReceipt.candidate, manual)
  assert.equal(adoptedReceipt.adopt.commit, manual)
  assert.deepEqual(adoptedReceipt.sessions, adoptedSettled.sessions)
  assert.deepEqual(adoptedReceipt.history[1].sessions, adoptedSettled.sessions)
  assert.deepEqual(adoptedReceipt.history[0].reviews, {})
  console.log('PASS Main adopted the manual SHA and both reviewers read the pinned candidate after the daily checkout moved')

  const recoveryCalls = (await modelCalls()).filter(call => /Engineering (standards|spec) Reviewer\./.test(call.last))
  for (const [work, marker] of [[resumed, recovered.marker], [adoptedSettled, adopted.marker]]) {
    const pair = recoveryCalls.filter(call => call.last.includes(`Candidate ${work.candidate}`))
    assert.equal(pair.length, 2)
    assert.ok(pair.every(call => {
      const set = new Set(call.toolNames)
      return set.has('read') && [...set].every(name => ['read', 'glob', 'grep', 'skill'].includes(name))
    }))
    assert.ok(pair.every(call => call.last.includes(marker)))
    assert.ok(pair.every(call => call.last.includes('Pinned Verification Evidence')))
    assert.ok(pair.every(call => call.last.includes('$ node --test issue-code.test.mjs issue-number.test.mjs [status: ok]')))
    const standards = pair.find(call => call.last.includes('Engineering standards Reviewer.')).last
    const spec = pair.find(call => call.last.includes('Engineering spec Reviewer.')).last
    assert.ok(standards.includes(sampleStandards.trim()) && standards.includes('Code-smell baseline') && !standards.includes(example.spec))
    assert.ok(spec.includes(example.spec) && !spec.includes(sampleStandards.trim()))
    assert.ok(pair.every(call => !call.watchHit))
  }
  assert.equal(new Set([main, ...Object.values(resumed.sessions), ...Object.values(adoptedSettled.sessions)]).size, 7)
  console.log('PASS resumed and adopted candidates got two fresh read-only reviewers with their own axis evidence')

  const batchPath = id => join(batchEvidence(id), 'state.json')
  const settled = async (id, status) => {
    let current
    const result = await eventually(`${id} batch to settle`, async () => {
      current = await loadJson(batchPath(id)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      return current?.status && current.status !== 'running' && current
    }, 120_000).catch(async error => {
      const trace = (await modelCalls()).slice(-8).map(call => ({
        input: call.last?.slice(0, 160), output: call.out?.map(block => block.name ?? block.text?.slice(0, 100)),
      }))
      throw new Error(`${error.message}\n${JSON.stringify({ status: current?.status ?? 'missing', stage: current?.stage, trace })}`, { cause: error })
    })
    assert.equal(result.status, status, JSON.stringify({ error: result.error, failures: result.failures }))
    return result
  }
  await send(batchCommands.invalid)
  await reply(/Engineering Spec request failed:.*cycle/)
  await assert.rejects(loadJson(batchPath('cyclic')), { code: 'ENOENT' })
  await send(batchCommands.happy)
  let healthy = await settled('parser', 'delivered')
  await reply(/Engineering Spec parser delivered/)
  assert.ok((await modelCalls()).some(call => /^\[Reply from Merger(?: \d+)?\]/.test(call.last)
    && call.last.includes('"id":"parser"')), 'the Merger brings the batch back to Chief')
  assert.equal(healthy.integration.commit, healthy.review.commit)
  assert.ok(healthy.integration.session)
  assert.ok(healthy.integration.commands > 0)
  assert.equal(healthy.integration.failed, 0)
  const [project, number, parser] = await Promise.all(['parser-project', 'parser-number', 'parser-parser'].map(memberState))
  assert.equal(project.attempts[0].base.commit, base)
  assert.equal(number.attempts[0].base.commit, base)
  assert.equal(git(repo, 'merge-base', project.attempts[0].candidate, parser.attempts[0].base.commit), project.attempts[0].candidate)
  assert.equal(git(repo, 'merge-base', number.attempts[0].candidate, parser.attempts[0].base.commit), number.attempts[0].candidate)
  assert.equal(Object.values(healthy.integrated).length, 3)
  assert.deepEqual(Object.values(healthy.review.reviews).map(review => review.verdict).sort(), ['pass', 'pass'])
  assert.equal(new Set(Object.values(healthy.review.sessions)).size, 2)
  assert.deepEqual(reviewerRows(healthy.review.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  assert.deepEqual(healthy.integration.skills, [
    { name: 'verify-candidate', result: 'loaded', session: healthy.integration.session },
  ])
  for (const load of healthy.review.skills) assert.equal(load.session, healthy.review.sessions[load.role])
  assert.equal(healthy.review.commit, git(repo, 'rev-parse', healthy.branch))
  const batchDiff = await api('engineering-diff', { owner: main, kind: 'batch', id: healthy.id })
  assert.equal(batchDiff.sha, healthy.review.commit)
  assert.equal(batchDiff.diff, await readFile(join(healthy.review.evidence, 'integrated.diff'), 'utf8'))
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  for (const ticket of [project, number, parser]) {
    const attempt = ticket.attempts[0]
    assert.deepEqual(attempt.reviews, {})
    await assert.rejects(realpath(attempt.worktree), { code: 'ENOENT' })
  }
  await send(batchCommands.happy)
  await reply(/Engineering Spec receipt:.*"id":"parser",.*"status":"delivered"/)
  assert.equal((await memberState('parser-project')).attempts.length, 1)
  await send(batchCommands.duplicate)
  await reply(/Engineering Spec request failed:.*parser-project is already in use/)
  console.log('PASS Spec admitted two parallel Tickets, held dependencies, and reviewed the final integration SHA')

  await send(batchCommands.failure)
  const blocked = await settled('recover-parser', 'blocked')
  await reply(/Engineering Spec recover-parser blocked/)
  assert.match(blocked.error, /Some Tickets still need rework/)
  const failed = (await memberState('recover-parser-number')).attempts[0]
  assert.equal(failed.status, 'rework')
  assert.equal(failed.reviews.spec.verdict, 'rework')
  assert.match(failed.reviews.spec.findings[0], /batch-number\.mjs:1/)
  await assert.rejects(memberState('recover-parser-parser'), { code: 'ENOENT' })
  assert.equal(git(repo, 'rev-parse', blocked.branch), blocked.integrated['recover-parser-project'].commit)
  await send(batchCommands.rework)
  let repaired = await eventually('failed batch to be delivered after rework', async () => {
    const current = await loadJson(batchPath('recover-parser'))
    return current.status === 'delivered' && current
  }, 120_000)
  await reply(/Engineering Spec recover-parser delivered/)
  const retried = (await memberState('recover-parser-number')).attempts.at(-1)
  assert.equal(retried.number, 2)
  assert.equal(retried.base.commit, blocked.integrated['recover-parser-project'].commit)
  assert.equal(git(repo, 'merge-base', failed.candidate, repaired.review.commit), failed.base.commit)
  assert.equal(git(repo, 'rev-parse', repaired.branch), repaired.review.commit)
  assert.deepEqual(reviewerRows(repaired.review.skills), [['spec', 'code-review', 'loaded'], ['standards', 'code-review', 'loaded']].sort())
  for (const load of repaired.review.skills) assert.equal(load.session, repaired.review.sessions[load.role])
  console.log('PASS high-risk member Spec review blocked an incompatible Ticket and explicit rework delivered')

  // Reproduce the persisted state where Git moved but the final acknowledgement did not reach disk.
  const verifiedTip = healthy.review.commit
  await stop(web.child)
  healthy.pending = healthy.integrated['parser-parser']
  delete healthy.integrated['parser-parser']
  delete healthy.review
  healthy.status = 'running'
  healthy.stage = 'integration'
  await writeFile(batchPath('parser'), `${JSON.stringify(healthy, null, 2)}\n`)

  // Reproduce a stop after one final verdict was written for a tested commit.
  const reviewedTip = repaired.review.commit
  const recordedReview = { ...repaired.review, evidence: join(batchEvidence(repaired.id), 'review-before-stop'),
    reviews: { standards: { verdict: 'rework', findings: [finalReviewFinding] } } }
  await mkdir(recordedReview.evidence)
  for (const name of ['integrated-verification.md', 'integrated.diff']) {
    await copyFile(join(repaired.review.evidence, name), join(recordedReview.evidence, name))
  }
  await writeFile(join(recordedReview.evidence, 'standards.md'), `${JSON.stringify(recordedReview.reviews.standards)}\n`)
  await writeFile(batchPath(repaired.id), `${JSON.stringify({ ...repaired, status: 'running', stage: 'review', review: recordedReview }, null, 2)}\n`)
  web = await boot()
  api = await connect(web.url)
  await api('state')
  await send(batchCommands.overview)
  await reply(/批次 parser 已中断，下一步恢复批次。/)
  await reply(/批次 recover-parser 等待评审返工。/)
  assert.equal((await loadJson(batchPath('parser'))).status, 'interrupted')
  assert.equal((await loadJson(batchPath(repaired.id))).status, 'blocked')
  await send(batchCommands.status)
  await reply(/Engineering Spec receipt:.*"id":"parser",.*"status":"interrupted"/)
  const reconciled = await loadJson(batchPath('parser'))
  assert.equal(reconciled.pending, undefined)
  assert.equal(reconciled.integrated['parser-parser'].commit, verifiedTip)
  await send(batchCommands.resume)
  healthy = await eventually('batch verified after resume', async () => {
    const current = await loadJson(batchPath('parser'))
    return current.status === 'delivered' && current
  }, 120_000)
  assert.equal(healthy.review.commit, verifiedTip)
  assert.equal(git(repo, 'rev-parse', healthy.branch), verifiedTip)
  assert.equal((await memberState('parser-parser')).attempts.length, 1)
  console.log('PASS restart reconciled the published Git commit and resume did not merge the Ticket twice')

  const beforeResume = (await modelCalls()).length
  await send(batchCommands.resumeReview)
  await reply(/Engineering Spec receipt:.*"id":"recover-parser",.*"status":"blocked","stage":"review".*Rework the relevant Ticket/)
  assert.deepEqual((await loadJson(batchPath(repaired.id))).review, recordedReview)
  assert.equal(git(repo, 'rev-parse', repaired.branch), reviewedTip)
  assert.ok((await modelCalls()).slice(beforeResume).every(call => !/(?:^|\n)Engineering (standards|spec) Reviewer\./.test(call.last)))

  await send(batchCommands.reworkReview)
  repaired = await eventually('batch delivered after its recorded review rework', async () => {
    const current = await loadJson(batchPath('recover-parser'))
    return current.status === 'delivered' && current
  }, 120_000)
  assert.notEqual(repaired.review.commit, reviewedTip)
  assert.equal(git(repo, 'rev-parse', repaired.branch), repaired.review.commit)
  assert.deepEqual(Object.values(repaired.review.reviews).map(review => review.verdict).sort(), ['pass', 'pass'])
  const afterReview = (await memberState('recover-parser-number')).attempts.at(-1)
  assert.equal(afterReview.number, 3)
  assert.equal(afterReview.base.commit, reviewedTip)
  assert.equal(repaired.integrated['recover-parser-number'].candidate, afterReview.candidate)
  assert.match(git(repo, 'show', `${repaired.review.commit}:batch-number.mjs`), /typeof text === 'string'/)
  assert.match(await readFile(join(recordedReview.evidence, 'standards.md'), 'utf8'), /public input must be text/)
  console.log('PASS recovery preserved a final rework verdict and explicit rework passed review on a new integration commit')

  const continued = continuity && await runContinuity({
    api: (...args) => api(...args),
    eventually, git, main, home, repo, gates, modelCalls, flash: model.ref,
    restart: async () => {
      signalProcess(web.child, 'SIGKILL')
      await eventually('hard stop during continuity case', () => exited(web.child))
      web = await boot()
      api = await connect(web.url)
      await api('state')
    },
  })

  if (output) {
    await mkdir(output)
    for (const name of ['spec.md', 'ticket.md', 'retro.md']) await copyFile(join(evidence, name), join(output, name))
    for (const { number } of [first, second]) {
      const folder = `attempt-${number}`
      await mkdir(join(output, folder))
      for (const name of ['implementer.md', 'verification.md', 'candidate.diff', 'standards.md', 'spec.md']) {
        await copyFile(join(evidence, folder, name), join(output, folder, name))
      }
    }
    const result = { upstream: '5e9b7da8882da3b68d8a0624342708c2150a9156', dsh: '0.2.2-rc.1', mattRevision, node: process.version,
      fork: git(plugin, 'rev-parse', 'HEAD'), workingTreeChanges: Boolean(git(plugin, 'status', '--porcelain')),
      base, ticket: example.id, mainStableAfterRestart: true, isolatedTaskSessions: sessions.length,
      chiefContinuity: { main, previousSession, beforeHardStop, afterHardStop, earlierParts },
      attempts: [first, second].map(({ number, candidate, branch, checks, reviews, status }) => ({ number, candidate, branch, checks, reviews, status })) }
    await writeFile(join(output, 'verification.json'), `${JSON.stringify(result, null, 2)}\n`)
    await copyFile(join(noStandardsDir, 'attempt-1', 'verification.md'), join(output, 'failed-skill-verification.md'))
    await writeFile(join(output, 'skill-loads.json'), `${JSON.stringify({
      ticketReceipt: { sessions: receipt.sessions, skills: receipt.skills },
      failedSkillAttempt: { sessions: fallbackAttempt.sessions, skills: fallbackAttempt.skills },
      batchReviews: [healthy, repaired].map(batch => ({ id: batch.id, sessions: batch.review.sessions, skills: batch.review.skills })),
    }, null, 2)}\n`)
    const refs = [git(repo, 'symbolic-ref', 'HEAD'), ...[first, second].map(attempt => `refs/heads/${attempt.branch}`)]
    git(repo, 'bundle', 'create', join(output, 'candidates.bundle'), ...refs)
    git(repo, 'bundle', 'verify', join(output, 'candidates.bundle'))
    const recoveryOutput = join(output, 'recovery')
    await mkdir(recoveryOutput)
    const summarize = work => ({ number: work.number, status: work.status, candidate: work.candidate, worktree: work.worktree,
      branch: work.branch, sessions: work.sessions, reviews: work.reviews, checks: work.checks,
      continuation: work.continuation, adopt: work.adopt })
    for (const [id, directory, work] of [[recovered.id, recoveredEvidence, resumed], [adopted.id, adoptedEvidence, adoptedSettled]]) {
      const folder = join(recoveryOutput, id)
      await mkdir(folder)
      for (const name of ['state.json', 'spec.md', 'ticket.md']) await copyFile(join(directory, name), join(folder, name))
      for (const name of ['implementer.md', 'verifier.md', 'verification.md', 'verification.json', 'candidate.diff', 'standards.md', 'spec.md', 'source.md']) {
        await copyFile(join(directory, `attempt-${work.number}`, name), join(folder, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    }
    await writeFile(join(recoveryOutput, 'verification.json'), `${JSON.stringify({
      recovered: summarize(resumed), adopted: summarize(adoptedSettled), manual,
      reviewers: [resumed, adoptedSettled].map(work => ({
        candidate: work.candidate,
        standards: work.sessions.standards, spec: work.sessions.spec,
        verdicts: Object.fromEntries(Object.entries(work.reviews).map(([axis, review]) => [axis, review.verdict])),
      })),
    }, null, 2)}\n`)
    const recoveryRefs = [git(repo, 'symbolic-ref', 'HEAD'), `refs/heads/${resumed.branch}`, `refs/heads/${adopted.branch}`]
    git(repo, 'bundle', 'create', join(recoveryOutput, 'candidates.bundle'), ...recoveryRefs)
    git(repo, 'bundle', 'verify', join(recoveryOutput, 'candidates.bundle'))
    const batchOutput = join(output, 'batches')
    await mkdir(batchOutput)
    for (const batch of [healthy, repaired]) {
      await mkdir(join(batchOutput, batch.id))
      for (const name of ['integrated-verification.md', 'integrated.diff', 'standards.md', 'spec.md']) {
        await copyFile(join(batch.review.evidence, name), join(batchOutput, batch.id, name))
      }
    }
    await copyFile(join(home, 'bot', 'engineering', 'recover-parser-number', 'attempt-1', 'spec.md'), join(batchOutput, 'failed-number-review.md'))
    const batches = [healthy, repaired].map(batch => ({
      id: batch.id, base: batch.base.commit, branch: batch.branch, commit: batch.review.commit,
      integrated: batch.integrated, reviews: batch.review.reviews,
    }))
    await writeFile(join(batchOutput, 'verification.json'), `${JSON.stringify({ batches, reconciledWithoutNewMerge: true,
      failedAttempt: { candidate: failed.candidate, branch: failed.branch, checks: failed.checks },
    }, null, 2)}\n`)
    const integrationRefs = [git(repo, 'symbolic-ref', 'HEAD'), ...batches.map(batch => `refs/heads/${batch.branch}`), `refs/heads/${failed.branch}`]
    git(repo, 'bundle', 'create', join(batchOutput, 'candidates.bundle'), ...integrationRefs)
    git(repo, 'bundle', 'verify', join(batchOutput, 'candidates.bundle'))
    if (continued) {
      const environment = { fork: git(plugin, 'rev-parse', 'HEAD'), workingTreeChanges: Boolean(git(plugin, 'status', '--porcelain')),
        dsh: result.dsh, mattRevision, node: process.version }
      await writeFile(join(output, 'continuity.json'), `${JSON.stringify({ environment, ...continued }, null, 2)}\n`)
      const branches = [git(repo, 'symbolic-ref', 'HEAD'), ...[continued.formatter, continued.batch].map(work => `refs/heads/${work.branch}`)]
      const bundle = join(output, 'continuity.bundle')
      git(repo, 'bundle', 'create', bundle, ...branches)
      git(repo, 'bundle', 'verify', bundle)
    }
    console.log(`Saved the test evidence and verified Git bundle in ${output}`)
  }

  // A conditional "merge when it passes" approval and an ordinary Bot's chat
  // praise cannot release a commit that landed after both axes passed.
  await send(dialogue.praise)
  await reply(/聊天评审。它只能作为补充意见/)
  await send(dialogue.conditional)
  await reply(/条件式授权。交付仍以工单里与最终 SHA 匹配的验证和两轴结论为准/)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  await writeFile(join(second.worktree, 'docs/unreviewed.md'), '# Unreviewed follow-up\n')
  git(second.worktree, 'add', '--', 'docs/unreviewed.md')
  git(second.worktree, '-c', 'user.name=Demo Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Add an unreviewed follow-up')
  const moved = git(second.worktree, 'rev-parse', 'HEAD')
  assert.notEqual(moved, second.candidate)
  await send(`${dialogue.merge} ${second.candidate} ${JSON.stringify(repo)}`)
  await reply(new RegExp(`Engineering request failed:.*final SHA ${moved} has no project verification, Standards review and Spec review`))
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  await send(dialogue.status)
  await reply(new RegExp(`"delivery":\\{"state":"blocked","reviewed":"${second.candidate}","final":"${moved}".*"missing":\\["verification","standards","spec"\\]`))
  assert.equal((await attempts()).length, 2)
  assert.equal((await attempts())[1].candidate, second.candidate)
  console.log('PASS a conditional merge approval and a Bot chat review could not release an unreviewed follow-up SHA')

  // Keep B. The user picks the full final branch tip and the existing adopt
  // entry re-runs verification and opens fresh Standards/Spec Sessions on B.
  const adoptErrors = (await chat()).items.filter(item => item.kind === 'bot' && typeof item.text === 'string'
    && item.text.startsWith('Engineering request failed:')).length
  await send(`${dialogue.adoptFinal}${moved} branch ${second.branch} worktree ${second.worktree}，确认采纳。`)
  await eventually('the adopt request to be accepted', async () => {
    const failures = (await chat()).items.filter(item => item.kind === 'bot' && typeof item.text === 'string'
      && item.text.startsWith('Engineering request failed:'))
    if (failures.length > adoptErrors) throw new Error(failures.at(-1).text)
    return (await attempts()).length >= 3
  })
  const adoptedFinal = await eventually('the adopted final branch tip to settle', async () => {
    const attempt = (await attempts())[2]
    return attempt && attempt.status !== 'running' ? attempt : undefined
  }, 120_000).catch(async error => {
    const items = (await chat()).items.slice(-6).map(item => ({ kind: item.kind, text: String(item.text ?? '').slice(0, 500) }))
    throw new Error(`${error.message}\n${JSON.stringify(items, null, 2)}`, { cause: error })
  })
  assert.equal(adoptedFinal.status, 'delivered', adoptedFinal.error)
  assert.equal(adoptedFinal.candidate, moved)
  assert.equal(adoptedFinal.adopt.commit, moved)
  assert.equal(adoptedFinal.adopt.branch, second.branch)
  assert.equal(adoptedFinal.adopt.branchTip, moved)
  assert.match(adoptedFinal.verification, /\$ node --test issue-code\.test\.mjs issue-number\.test\.mjs \[status: ok\]/)
  assert.equal(adoptedFinal.checks.failedCommands, 0)
  assert.doesNotMatch(adoptedFinal.verification, /status: (?:unknown|aborted)/)
  const priorSessions = new Set(Object.values(second.sessions))
  for (const role of ['verifier', 'standards', 'spec']) {
    assert.ok(adoptedFinal.sessions[role], `adopt opened a ${role} Session`)
    assert.ok(!priorSessions.has(adoptedFinal.sessions[role]), `adopt opened a fresh ${role} Session`)
  }
  assert.equal(new Set(Object.values(adoptedFinal.sessions)).size, 3)
  assert.equal((await attempts()).length, 3)
  const earlier = (await attempts())[1]
  assert.equal(earlier.candidate, second.candidate)
  assert.equal(earlier.status, 'delivered')
  assert.deepEqual(earlier.reviews, second.reviews)
  assert.deepEqual(earlier.sessions, second.sessions)
  await send(dialogue.status)
  await reply(new RegExp(`"attempt":3,"status":"delivered".*"candidate":"${moved}".*"delivery":\\{"state":"ready","reviewed":"${moved}","final":"${moved}"`))
  console.log('PASS the full final branch tip was adopted, re-verified and reviewed by fresh Standards/Spec Sessions')

  // The explicit confirmation now releases B, not the earlier A candidate.
  if (git(repo, 'status', '--porcelain')) {
    await rm(join(repo, '.scratch'), { recursive: true, force: true })
  }
  await send(`${dialogue.merge} ${moved} ${JSON.stringify(repo)}`)
  const merged = await nextReceipt('merged Ticket receipt', text => text.includes('"delivery":{"state":"merged"'))
  assert.equal(merged.attempt, 3)
  assert.equal(merged.candidate, moved)
  assert.equal(merged.merge.merged, moved)
  assert.equal(merged.merge.alreadyMerged, false)
  assert.equal(merged.delivery.final, moved)
  assert.equal(merged.delivery.reviewed, moved)
  assert.equal(merged.history.length, 3)
  assert.equal(merged.history[1].candidate, second.candidate)
  assert.equal(merged.history[1].reviews.standards.verdict, 'pass')
  assert.equal(merged.history[2].candidate, moved)
  assert.equal(git(repo, 'show', '-s', '--format=%P', merged.merge.mergeCommit), `${base} ${moved}`)
  assert.equal(`${git(repo, 'show', `HEAD:${example.docFile}`)}\n`, example.docContent)
  assert.equal(git(repo, 'rev-parse', `refs/heads/${second.branch}`), moved)
  assert.equal(git(second.worktree, 'rev-parse', 'HEAD'), moved)
  await assert.rejects(realpath(adoptedFinal.worktree), { code: 'ENOENT' })
  console.log('PASS user-confirmed --no-ff merged B while A history, evidence and verdicts stayed readable')

  // Replaying the merge keeps the same merge commit, and Retro points at B.
  const beforeReplay = git(repo, 'rev-parse', 'HEAD')
  await send(`${dialogue.merge} ${moved} ${JSON.stringify(repo)}`)
  const replayed = await nextReceipt('replayed merge receipt', text => text.includes(merged.merge.mergeCommit))
  assert.equal(replayed.merge.mergeCommit, merged.merge.mergeCommit)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), beforeReplay)
  await send(dialogue.retro)
  const retro = await nextReceipt('Retro receipt for the merged delivery',
    text => text.includes('"retro":true') && text.includes(merged.merge.mergeCommit))
  assert.equal(retro.candidate, moved)
  assert.equal(retro.merge.mergeCommit, merged.merge.mergeCommit)
  assert.equal(retro.history.length, 3)
  assert.match(await readFile(join(evidence, 'retro.md'), 'utf8'), /prefer-const/)
  console.log('PASS final-SHA merge, duplicate request and Retro all refer to the same delivery')
  if (output) {
    const finalOutput = join(output, 'final')
    await mkdir(finalOutput)
    for (const name of ['candidate.diff', 'verifier.md', 'verification.md', 'source.md', 'standards.md', 'spec.md']) {
      await copyFile(join(evidence, `attempt-${adoptedFinal.number}`, name), join(finalOutput, name))
    }
    await writeFile(join(output, 'final-delivery.json'), `${JSON.stringify({
      ticket: example.id,
      earlier: { attempt: second.number, candidate: second.candidate, sessions: second.sessions, reviews: second.reviews },
      final: { attempt: adoptedFinal.number, candidate: moved, branch: second.branch, adopt: adoptedFinal.adopt,
        checks: adoptedFinal.checks, sessions: adoptedFinal.sessions, reviews: adoptedFinal.reviews,
        verification: adoptedFinal.verification },
      merged: merged.merge,
      history: merged.history,
      replay: { mergeCommit: replayed.merge.mergeCommit, head: beforeReplay },
      retro: { candidate: retro.candidate, mergeCommit: retro.merge.mergeCommit, history: retro.history.length },
    }, null, 2)}\n`)
  }

  const mergedBatch = await api('engineering-spec-merge', { owner: main, repo, id: 'parser', confirm: true, expectedCommit: healthy.review.commit })
  assert.ok(mergedBatch.merge?.mergeCommit)
  const batchMergeParents = git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(/\s+/)
  assert.equal(batchMergeParents.length, 3, 'Expected a --no-ff merge commit for parser batch')
  assert.match(git(repo, 'show', 'HEAD:batch-parser.mjs'), /parseIssueCode/)
  console.log('PASS user-confirmed --no-ff merges landed standalone ticket and Spec batch cleanly')
} finally {
  for (const child of children.reverse()) await stop(child)
  await rm(sandbox, { recursive: true, force: true })
}
