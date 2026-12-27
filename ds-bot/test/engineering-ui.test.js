import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

function bootHost(t) {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-eng-ui-'))
  const home = join(root, 'bot')
  const ctx = fakeContext()
  const workspaces = new Map()
  let sessions = 0
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async path => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: () => {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })
  return { root, home, rt, ctx, call: (endpoint, payload) => rt.channelCall(endpoint, payload) }
}

function makeGitRepo(root, name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'add', '.'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  // Match the host's fs.promises.realpath expansion of Windows 8.3 temp paths.
  return realpathSync.native(dir)
}

test('api/bot engineering endpoints manage projects and require confirmation for merge', async t => {
  const { root, home, rt, call } = bootHost(t)
  await rt.bootstrap()
  const repoA = makeGitRepo(root, 'repo-a')
  const repoB = makeGitRepo(root, 'repo-b')

  const initial = await call('engineering-state', {})
  assert.equal(initial.ok, true, initial.error?.message)
  assert.equal(initial.value.activeRepo, null)
  assert.deepEqual(initial.value.projects, [])

  const regA = await call('engineering-project-register', { repo: repoA })
  assert.equal(regA.ok, true, regA.error?.message)
  assert.equal(regA.value.activeRepo, repoA)

  await call('engineering-project-register', { repo: repoB, select: false })
  const selB = await call('engineering-project-select', { repo: repoB })
  assert.equal(selB.ok, true, selB.error?.message)
  assert.equal(selB.value.activeRepo, repoB)

  const state = await call('engineering-state', {})
  assert.equal(state.value.activeRepo, repoB)
  assert.equal(state.value.projects.length, 2)

  // Delivered standalone ticket merge via api/bot
  const mainId = rt.state.mainBotIds[0]
  assert.equal(rt.state.bots[mainId].workDir, repoB)
  const baseCommit = execFileSync('git', ['-C', repoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const worktrees = selB.value.project.worktrees
  const { openCheckout } = await import('../src/host/engineering-worktree.js')
  const checkout = await openCheckout({ repo: repoB, worktrees }, { repo: repoB, commit: baseCommit, standards: '', standardsFiles: [] }, 'ui-t1-r1')
  await checkout.write('docs/ui.md', '# UI\n')
  const { commit } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'ui-t1')
  mkdirSync(ticketDir, { recursive: true })
  writeFileSync(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'ui-t1', owner: mainId, project: { repo: repoB, worktrees }, base: { repo: repoB, commit: baseCommit },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'r1', status: 'delivered', stage: 'delivered', worktree: checkout.path, branch: checkout.branch, candidate: commit,
      verification: '$ npm test [status: ok]', checks: { commands: 1, failedCommands: 0 },
      reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } } }],
  }))

  const unconfirmed = await call('engineering-ticket-merge', { id: 'ui-t1', repo: repoB })
  assert.equal(unconfirmed.ok, false)
  assert.match(unconfirmed.error.message, /explicit confirmation/i)

  for (const expectedCommit of [undefined, baseCommit, commit.slice(0, 8)]) {
    const stale = await call('engineering-ticket-merge', { id: 'ui-t1', repo: repoB, confirm: true, expectedCommit })
    assert.equal(stale.ok, false, 'merging requires the exact commit the user viewed')
    assert.match(stale.error.message, /candidate.*SHA/i)
    assert.equal(execFileSync('git', ['-C', repoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseCommit)
  }
  const staleProject = await call('engineering-ticket-merge', {
    id: 'ui-t1', repo: repoA, expectedCommit: commit, confirm: true,
  })
  assert.equal(staleProject.ok, false, 'the user confirmed a different project')
  assert.match(staleProject.error.message, /project/i)
  const withoutRepo = await call('engineering-ticket-merge', { id: 'ui-t1', confirm: true, expectedCommit: commit })
  assert.equal(withoutRepo.ok, false)
  assert.match(withoutRepo.error.message, /project/i)
  const merged = await call('engineering-ticket-merge', { id: 'ui-t1', repo: repoB, confirm: true, expectedCommit: commit })
  assert.equal(merged.ok, true, merged.error?.message)
  assert.equal(merged.value.merge.merged, commit)

  const removed = await call('engineering-project-remove', { repo: repoA })
  assert.equal(removed.ok, true)
  assert.equal(removed.value.projects.length, 1)
})

test('an engineering batch checks the current model catalog after a settings update', async t => {
  const { root, rt, ctx, call } = bootHost(t)
  let served = true
  ctx.llm.listProviders = () => [{ id: 'mock' }]
  ctx.llm.listModels = async () => served ? [{ id: 'model' }] : []
  await rt.bootstrap()
  const repo = makeGitRepo(root, 'model-catalog')
  const owner = rt.state.mainBotIds[0]
  const registered = await call('engineering-project-register', { repo })
  assert.equal(registered.ok, true, registered.error?.message)
  const sessionId = rt.chatOf(owner)
  const start = id => ctx.registeredTools.get('engineering_spec').execute({
    action: 'start', id, spec: 'Approved Spec', review: false,
    tickets: [{ id: `${id}-ticket`, ticket: 'Approved Ticket', blockedBy: [] }],
  }, {
    signal: new AbortController().signal,
    agent: { id: sessionId, session: { requestHeader: () => ({ config: { provider: 'mock', model: 'model' } }) } },
  })

  await ctx.emitAsync('settings/document-updated')
  assert.equal(rt.isUsable('mock/model'), false, 'the cached catalog is empty before the next read')
  const accepted = JSON.parse(await start('catalog-reloaded'))
  assert.equal(accepted.status, 'running')

  served = false
  await ctx.emitAsync('settings/document-updated')
  await assert.rejects(start('model-removed'), /Merger Bot .* uses mock\/model, which is not served/)
})

test('api/bot engineering state prepares every roster role as a real Bot of the project', async t => {
  const { root, rt, ctx, call } = bootHost(t)
  await rt.bootstrap()
  const repoA = makeGitRepo(root, 'roles-a')
  const repoB = makeGitRepo(root, 'roles-b')
  const mainId = rt.state.mainBotIds[0]
  const botCount = Object.keys(rt.state.bots).length

  const empty = await call('engineering-state', { owner: mainId })
  assert.equal(empty.ok, true, empty.error?.message)
  assert.equal(empty.value.roles, null, 'roles appear with an engineering project')

  const registered = await call('engineering-project-register', { repo: repoA })
  assert.equal(registered.ok, true, registered.error?.message)
  assert.equal(Object.keys(rt.state.bots).length, botCount + 9, 'registration prepares the sidebar before the engineering panel opens')
  const stateA = await call('engineering-state', { owner: mainId })
  assert.equal(stateA.ok, true, stateA.error?.message)
  const roles = stateA.value.roles
  assert.ok(roles, 'the active project prepares the engineering roles')
  assert.equal(roles.repo, repoA)
  assert.equal(roles.name, 'roles-a')
  assert.equal(roles.main.id, mainId)
  assert.equal(roles.main.name, rt.state.bots[mainId].name)
  assert.ok(roles.main.sessionId, 'Main keeps its long-lived chat Session')
  assert.deepEqual(roles.items.map(item => item.id),
    ['main', 'implementer', 'standards', 'spec', 'verifier', 'merger', 'researcher', 'prototyper', 'debugger', 'architect'])
  assert.equal(roles.section.name, 'roles-a')
  // Every role but Chief is a real team Bot, in the project's own section, with the
  // role's duty as its instructions.
  for (const item of roles.items.filter(entry => entry.id !== 'main')) {
    const bot = rt.state.bots[item.botId]
    assert.ok(bot, `${item.id} is a team Bot`)
    assert.equal(bot.sectionId, roles.section.id)
    assert.ok(bot.instructions.length > 0)
    assert.equal(item.problem, 'No model is set for this Bot.')
  }
  assert.equal(Object.keys(rt.state.bots).length, botCount + 9, 'the roster is real team Bots')
  const firstIds = roles.items.map(item => item.botId)

  // Selecting the same project again prepares nothing and keeps every identity.
  await call('engineering-project-select', { repo: repoA })
  const again = await call('engineering-state', { owner: mainId })
  assert.deepEqual(again.value.roles.items.map(item => item.botId), firstIds)
  assert.equal(Object.keys(rt.state.bots).length, botCount + 9)

  // Another project has a roster of its own, in its own section.
  await call('engineering-project-register', { repo: repoB, select: false })
  await call('engineering-project-select', { repo: repoB })
  const stateB = await call('engineering-state', { owner: mainId })
  assert.equal(stateB.value.roles.repo, repoB)
  assert.equal(stateB.value.roles.main.sessionId, roles.main.sessionId, 'switching projects keeps the Main chat')
  assert.equal(stateB.value.roles.section.name, 'roles-b')
  assert.notEqual(stateB.value.roles.items[1].botId, firstIds[1])
  assert.equal(Object.keys(rt.state.bots).length, botCount + 18)
  const settledTask = { sessionId: 'settled-task-a', status: 'completed' }
  rt.state.bots[firstIds[1]].tasks = [settledTask]
  rt.taskOwners.set(settledTask.sessionId, { botId: firstIds[1], task: settledTask })
  await rt.save()
  for (const endpoint of ['engineering-task-stop', 'engineering-task-open']) {
    const outsideProject = await call(endpoint, { owner: mainId, sessionId: 'settled-task-a' })
    assert.equal(outsideProject.ok, false)
    assert.match(outsideProject.error.message, /task of this project/)
  }

  // Switching back shows the first project's Bots again.
  await call('engineering-project-select', { repo: repoA })
  const back = await call('engineering-state', { owner: mainId })
  assert.equal(back.value.roles.repo, repoA)
  assert.deepEqual(back.value.roles.items.map(item => item.botId), firstIds)
  assert.equal(Object.keys(rt.state.bots).length, botCount + 18)
  const alreadySettled = await call('engineering-task-stop', { owner: mainId, sessionId: 'settled-task-a' })
  assert.deepEqual(alreadySettled, { ok: true, value: false })
  const reopened = []
  ctx.workspaceRegistry.archivedSessionIds = [settledTask.sessionId]
  ctx.workspaceRegistry.unarchiveSession = async id => reopened.push(id)
  const opened = await call('engineering-task-open', { owner: mainId, sessionId: 'settled-task-a' })
  assert.deepEqual(opened, { ok: true, value: 'settled-task-a' })
  assert.deepEqual(reopened, [settledTask.sessionId])
})

test('api/bot serves pinned plain-text diffs for delivered tickets and batches in the active project', async t => {
  const { root, home, rt, call } = bootHost(t)
  await rt.bootstrap()
  const repoA = makeGitRepo(root, 'diff-a')
  const repoB = makeGitRepo(root, 'diff-b')
  const registered = await call('engineering-project-register', { repo: repoA })
  assert.equal(registered.ok, true, registered.error?.message)
  const mainId = rt.state.mainBotIds[0]
  const worktrees = registered.value.project.worktrees
  const base = execFileSync('git', ['-C', repoA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const { openCheckout } = await import('../src/host/engineering-worktree.js')
  const checkout = await openCheckout({ repo: repoA, worktrees }, { repo: repoA, commit: base, standards: '', standardsFiles: [] }, 'diff-t1-r1')
  await checkout.write('docs/diff.md', '# Diff\n')
  const { commit } = await checkout.commit()

  const ticketDir = join(home, 'engineering', 'diff-t1')
  mkdirSync(join(ticketDir, 'attempt-1'), { recursive: true })
  writeFileSync(join(ticketDir, 'attempt-1', 'candidate.diff'), 'diff --git a/docs/diff.md b/docs/diff.md\n+Diff\n')
  writeFileSync(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'diff-t1', owner: mainId, project: { repo: repoA, worktrees }, base: { repo: repoA, commit: base },
    spec: 'Spec', body: 'Ticket',
    attempts: [{ number: 1, runId: 'r1', status: 'delivered', stage: 'delivered', branch: checkout.branch, candidate: commit }],
  }))

  const ticketDiff = await call('engineering-diff', { kind: 'ticket', id: 'diff-t1' })
  assert.equal(ticketDiff.ok, true, ticketDiff.error?.message)
  assert.equal(ticketDiff.value.sha, commit)
  assert.match(ticketDiff.value.diff, /\+Diff/)

  const denied = await call('engineering-diff', { owner: 'not-main', kind: 'ticket', id: 'diff-t1' })
  assert.equal(denied.ok, false)
  assert.match(denied.error.message, /Only a Main Bot/)

  await call('engineering-project-register', { repo: repoB, select: true })
  const otherProject = await call('engineering-diff', { kind: 'ticket', id: 'diff-t1' })
  assert.equal(otherProject.ok, false)
  assert.match(otherProject.error.message, /another engineering project/)
  await call('engineering-project-select', { repo: repoA })

  const evidence = join(home, 'engineering', '.specs', 'diff-batch', 'review-fixed')
  mkdirSync(evidence, { recursive: true })
  writeFileSync(join(evidence, 'integrated.diff'), 'diff --git a/docs/batch.md b/docs/batch.md\n+Batch\n')
  writeFileSync(join(home, 'engineering', '.specs', 'diff-batch', 'state.json'), JSON.stringify({
    id: 'diff-batch', owner: mainId, project: { repo: repoA, worktrees }, base: { repo: repoA, commit: base },
    branch: 'engineering/spec-diff-batch', status: 'delivered', stage: 'delivered', tickets: [],
    integrated: {}, failures: {}, review: { commit: base, evidence, reviews: {} },
  }))
  const batchDiff = await call('engineering-diff', { kind: 'batch', id: 'diff-batch' })
  assert.equal(batchDiff.ok, true, batchDiff.error?.message)
  assert.equal(batchDiff.value.sha, base)
  assert.match(batchDiff.value.diff, /\+Batch/)

  rmSync(join(ticketDir, 'attempt-1', 'candidate.diff'))
  const missingTicket = await call('engineering-diff', { kind: 'ticket', id: 'diff-t1' })
  assert.equal(missingTicket.ok, false)
  assert.match(missingTicket.error.message, /No recorded diff/)

  rmSync(join(evidence, 'integrated.diff'))
  const missingBatch = await call('engineering-diff', { kind: 'batch', id: 'diff-batch' })
  assert.equal(missingBatch.ok, false)
  assert.match(missingBatch.error.message, /No recorded diff/)
})

test('EngineeringSection UI registers/switches projects and guards merge behind explicit confirmation', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { EngineeringSection } from './src/client/engineering-panel.js'\nexport { installLocale, DICTIONARY } from './src/client/i18n.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const slots = []
  let idx = 0
  let concrete = null
  let props = {}
  const expand = (node) => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  let renderFn = () => expand(EngineeringSection(props))
  const rerender = () => { idx = 0; concrete = renderFn() }
  const effectQueue = []
  const react = {
    createContext: (initial) => ({ value: initial }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useSyncExternalStore: (_s, g) => g(),
    createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
    Fragment: 'fragment',
    useEffect(fn) { effectQueue.push(fn) },
    useLayoutEffect() {},
    useState: (init) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; rerender() }]
    },
    useMemo: make => make(),
    useRef: (current) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current }
      return slots[i]
    },
    useId: () => 'id',
  }
  const dom = new JSDOM('<!doctype html><body></body>')
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, document: dom.window.document, window: dom.window,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const { EngineeringSection, installLocale, DICTIONARY } = mod.exports
  const collect = (match, root = concrete, out = []) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (match(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(root)
    return out
  }
  const flatten = (node, out = []) => {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    flatten(node.props?.children, out)
    return out
  }

  const calls = []
  const ticketSha = 'a'.repeat(40)
  const batchSha = 'b'.repeat(40)
  let currentState = {
    activeRepo: '/repos/alpha',
    projects: [{ repo: '/repos/alpha', name: 'alpha' }, { repo: '/repos/beta', name: 'beta' }],
    roles: {
      repo: '/repos/alpha', name: 'alpha', section: { id: 'sec-alpha', name: 'alpha' },
      main: { id: 'main-1', name: 'Chief', role: 'Chief of Staff', sessionId: 'session-main' },
      items: [
        { id: 'main', role: 'chief', botId: 'main-1', name: 'Chief', label: 'Chief of Staff', model: 'deepseek/deepseek-flash', duty: 'Leads this project in this chat.', state: 'ready', work: [] },
        { id: 'implementer', role: 'implementer', botId: 'bot-impl', name: 'Implementer', label: 'Implementer', model: 'deepseek/deepseek-flash', state: 'ready', work: [] },
        { id: 'standards', role: 'standards', botId: 'bot-stand', name: 'Standards', label: 'Standards', model: 'deepseek/deepseek-flash', state: 'working', work: [{ kind: 'ticket', id: 'doc-review', attempt: 1, stage: 'review', session: 'session-standards', bot: 'bot-stand' }] },
        { id: 'spec', role: 'spec', botId: 'bot-spec', name: 'Spec', label: 'Spec', model: 'deepseek/deepseek-flash', state: 'working', work: [{ kind: 'ticket', id: 'doc-review', attempt: 1, stage: 'review', session: 'session-spec', bot: 'bot-spec' }] },
      ],
    },
    tickets: [
      { id: 'doc-update', attempt: 1, status: 'delivered', stage: 'delivered', candidate: ticketSha, targetBranch: 'hotfix', branch: 'engineering/doc-update' },
      { id: 'doc-review', attempt: 1, status: 'running', stage: 'review', branch: 'engineering/doc-review' },
    ],
    batches: [
      { id: 'spec-batch', status: 'delivered', stage: 'delivered', commit: batchSha, targetBranch: 'stable', branch: 'engineering/spec-batch' },
      { id: 'spec-failed', status: 'delivered', stage: 'delivered', commit: 'c'.repeat(40), branch: 'engineering/spec-failed' },
    ],
  }
  const actions = {
    folders: async () => ({ team: '/team', picker: null, folders: [] }),
    engineeringState: async () => currentState,
    engineeringRegister: async body => { calls.push(['register', { ...body }]); return currentState },
    engineeringSelect: async body => {
      calls.push(['select', { ...body }])
      currentState = {
        ...currentState, activeRepo: body.repo,
        roles: { ...currentState.roles, repo: body.repo, name: 'beta', section: { id: 'sec-beta', name: 'beta' },
          items: currentState.roles.items.map(item => ({ ...item, state: 'ready', work: [] })) },
      }
      return currentState
    },
    engineeringRemove: async body => { calls.push(['remove', { ...body }]); return currentState },
    engineeringMergeTicket: async body => {
      calls.push(['mergeTicket', { ...body }])
      currentState = { ...currentState, tickets: [{ ...currentState.tickets[0], merged: true, merge: { mergeCommit: '9999888877776666', branch: 'main' } }] }
      return currentState
    },
    engineeringMergeBatch: async body => { calls.push(['mergeBatch', { ...body }]); return currentState },
    engineeringDiff: async body => {
      calls.push(['diff', { ...body }])
      if (body.id === 'spec-failed') throw new Error('No recorded diff for this delivery.')
      return {
        kind: body.kind, id: body.id,
        sha: body.kind === 'ticket' ? ticketSha : batchSha,
        diff: body.kind === 'ticket' ? 'diff --git a/a b/a\n+alpha' : 'diff --git a/b b/b\n+beta',
      }
    },
  }
  props = { owner: 'main-1', roster: { readOnly: false }, actions, run: p => Promise.resolve(p).then(() => true) }
  renderFn = () => expand(EngineeringSection(props))
  rerender()
  while (effectQueue.length) effectQueue.shift()()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()

  const heading = collect(n => n.props?.className === 'bt-section-title' && flatten(n).join('') === 'Engineering roles')
  assert.equal(heading.length, 1, 'roles heading')
  const roleRows = collect(n => n.type === 'div' && n.props?.['data-role'] !== undefined)
  assert.deepEqual(roleRows.map(row => row.props['data-role']), ['main', 'implementer', 'standards', 'spec'])
  assert.deepEqual(roleRows.map(row => row.props['data-state']), ['ready', 'ready', 'working', 'working'])
  assert.match(flatten(roleRows[0]).join(' '), /Chief/)
  assert.match(flatten(roleRows[1]).join(' '), /Ready/)
  assert.match(flatten(roleRows[2]).join(' '), /doc-review/)
  assert.match(flatten(roleRows[2]).join(' '), /#1/)
  assert.equal(roleRows[2].props['data-state'], 'working')
  assert.match(flatten(roleRows[3]).join(' '), /doc-review/)
  assert.ok(collect(n => n.props?.['data-session'] === 'session-standards', roleRows[2])[0], 'Standards shows its Session')
  assert.ok(collect(n => n.props?.['data-session'] === 'session-spec', roleRows[3])[0], 'Spec shows its Session')
  const rolesNote = collect(n => n.props?.className === 'bt-note' && flatten(n).join(' ').includes('real Bots in the sidebar'))
  assert.equal(rolesNote.length, 1, 'engineering Sessions are distinguished from team Bots')

  // A recorded verdict stops that axis while the other reviewer Session keeps working.
  currentState = {
    ...currentState,
    roles: { ...currentState.roles,
      items: currentState.roles.items.map(item => item.id === 'standards' ? { ...item, state: 'ready', work: [] } : item) },
  }
  const refresh = collect(n => n.type === 'button' && flatten(n).join('') === 'Refresh')[0]
  assert.ok(refresh, 'roles refresh button')
  await refresh.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  const axisRows = collect(n => n.type === 'div' && n.props?.['data-role'] !== undefined)
  assert.deepEqual(axisRows.map(row => row.props['data-state']), ['ready', 'ready', 'ready', 'working'])
  assert.match(flatten(axisRows[2]).join(' '), /Ready/)
  assert.doesNotMatch(flatten(axisRows[2]).join(' '), /doc-review/)
  assert.match(flatten(axisRows[3]).join(' '), /Working/)
  assert.match(flatten(axisRows[3]).join(' '), /doc-review/)
  assert.ok(collect(n => n.props?.['data-session'] === 'session-spec', axisRows[3])[0], 'Spec keeps its Session')

  // A refresh that started before the switch can arrive after the new project.
  const stale = Promise.withResolvers()
  const alpha = currentState
  const state = actions.engineeringState
  actions.engineeringState = () => stale.promise
  refresh.props.onClick()
  actions.engineeringState = state
  // Switch project via select
  const select = collect(n => n.type === 'select')[0]
  assert.ok(select, 'project selector')
  await select.props.onChange({ target: { value: '/repos/beta' } })
  assert.deepEqual(calls[0], ['select', { owner: 'main-1', repo: '/repos/beta' }])
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  stale.resolve(alpha)
  await new Promise(resolve => setImmediate(resolve))
  const projectLabel = collect(n => typeof n.props?.className === 'string' && n.props.className.includes('bt-eng-role-project'))[0]
  assert.ok(projectLabel, 'role project label')
  assert.equal(flatten(projectLabel).join(''), 'beta')
  const switchedRoles = collect(n => n.type === 'div' && n.props?.['data-role'] !== undefined)
  assert.deepEqual(switchedRoles.map(row => row.props['data-state']), ['ready', 'ready', 'ready', 'ready'])

  // Register new project via path input + Add button
  const input = collect(n => n.type === 'input')[0]
  assert.ok(input, 'repo path input')
  input.props.onChange({ target: { value: '/repos/gamma' } })
  const addBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Add project')[0]
  assert.ok(addBtn, 'Add project button')
  addBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls[1], ['register', { owner: 'main-1', repo: '/repos/gamma' }])

  // Two-step merge confirmation on delivered ticket
  const ticketRow = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  assert.ok(ticketRow, 'delivered ticket row')
  const mergeBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Merge…', ticketRow)[0]
  assert.ok(mergeBtn, 'Merge button for delivered ticket')
  mergeBtn.props.onClick()
  assert.equal(calls.some(([k]) => k === 'mergeTicket'), false)
  const updatedTicketRow = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  const confirmBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Confirm merge', updatedTicketRow)[0]
  assert.ok(confirmBtn, 'Confirm merge button')
  assert.ok(flatten(updatedTicketRow).join('').includes('/repos/beta → hotfix'))
  await confirmBtn.props.onClick()
  assert.deepEqual(calls[2], ['mergeTicket', { owner: 'main-1', repo: '/repos/beta', id: 'doc-update', confirm: true, expectedCommit: ticketSha }])

  // Two-step merge confirmation on delivered batch
  const batchRow = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  const batchMergeBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Merge…', batchRow)[0]
  assert.ok(batchMergeBtn, 'Merge button for delivered batch')
  batchMergeBtn.props.onClick()
  const updatedBatchRow = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  const batchConfirmBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Confirm merge', updatedBatchRow)[0]
  assert.ok(flatten(updatedBatchRow).join('').includes('/repos/beta → stable'))
  await batchConfirmBtn.props.onClick()
  assert.deepEqual(calls[3], ['mergeBatch', { owner: 'main-1', repo: '/repos/beta', id: 'spec-batch', confirm: true, expectedCommit: batchSha }])

  // Read-only plain-text diffs with explicit commit SHAs for a Ticket and a batch.
  const ticketRowBeforeDiff = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  const ticketDiffBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'View diff', ticketRowBeforeDiff)[0]
  assert.ok(ticketDiffBtn, 'ticket diff button')
  await ticketDiffBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  const ticketRowWithDiff = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  assert.deepEqual(calls[4], ['diff', { owner: 'main-1', repo: '/repos/beta', kind: 'ticket', id: 'doc-update' }])
  assert.ok(flatten(ticketRowWithDiff).join('').includes(ticketSha), 'full ticket SHA')
  const ticketPatch = collect(n => n.type === 'pre', ticketRowWithDiff)[0]
  assert.ok(ticketPatch, 'ticket diff is plain text')
  assert.match(flatten(ticketPatch).join(''), /\+alpha/)

  const batchRowBeforeDiff = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  const batchDiffBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'View diff', batchRowBeforeDiff)[0]
  assert.ok(batchDiffBtn, 'batch diff button')
  await batchDiffBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  const batchRowWithDiff = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  assert.deepEqual(calls[5], ['diff', { owner: 'main-1', repo: '/repos/beta', kind: 'batch', id: 'spec-batch' }])
  assert.ok(flatten(batchRowWithDiff).join('').includes(batchSha), 'full batch SHA')
  const batchPatch = collect(n => n.type === 'pre', batchRowWithDiff)[0]
  assert.match(flatten(batchPatch).join(''), /\+beta/)

  const failedRow = collect(n => n.props?.['data-key'] === 'batch:spec-failed')[0]
  const failedDiffBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'View diff', failedRow)[0]
  await failedDiffBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  const failedRowAfter = collect(n => n.props?.['data-key'] === 'batch:spec-failed')[0]
  assert.match(flatten(failedRowAfter).join(''), /No recorded diff for this delivery/)

  // Another attempt can land while the user is looking at the previous diff.
  const button = (label, parent) => collect(n => n.type === 'button' && flatten(n).join('') === label, parent)[0]
  const batchView = () => collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  button('Merge…', batchView()).props.onClick()
  assert.ok(button('Confirm merge', batchView()))
  currentState = { ...currentState, batches: currentState.batches.map(batch => batch.id === 'spec-batch'
    ? { ...batch, commit: 'f'.repeat(40) } : batch) }
  await button('Refresh').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!flatten(batchView()).includes(batchSha))
  assert.equal(button('Confirm merge', batchView()), undefined)
  assert.ok(button('Merge…', batchView()))

  currentState = {
    ...currentState,
    batches: [{ ...currentState.batches[0], delivery: { state: 'blocked', moved: true, final: 'e'.repeat(40) } }],
    tickets: [
      { id: 'member', batch: 'spec-batch', status: 'ready', candidate: ticketSha, integrated: batchSha },
      { id: 'offline', status: 'delivered', candidate: batchSha, delivery: { state: 'blocked', unavailable: true } },
      { id: 'awaiting', batch: 'spec-batch', status: 'ready', candidate: ticketSha },
      { id: 'to-fix', status: 'rework', candidate: ticketSha,
        delivery: { state: 'blocked', reviewRequested: true, missing: ['spec'], axes: { standards: 'pass', spec: 'rework' } } },
      { id: 'good', status: 'delivered', candidate: batchSha,
        delivery: { state: 'ready', reviewRequested: false, missing: ['standards', 'spec'] } },
      ...Array.from({ length: 30 }, (_, i) => ({ id: 'archived-' + i, status: 'delivered', merged: true, candidate: ticketSha })),
    ],
  }
  await button('Refresh').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(flatten(batchView()).join('').includes('eeeeeee'))
  assert.equal(button('Merge…', batchView()), undefined)
  assert.equal(button('Merge…', collect(n => n.props?.['data-key'] === 'ticket:member')[0]), undefined)
  const label = key => flatten(collect(n => n.props?.['data-key'] === 'ticket:' + key)[0]).join(' ')
  assert.match(label('offline'), /Restore the original Git folder/)
  const offline = collect(n => n.props?.['data-key'] === 'ticket:offline')[0]
  assert.ok(button('View diff', offline))
  assert.equal(button('Merge…', offline), undefined)
  assert.match(label('member'), /spec-batch/)
  assert.match(label('member'), /Done/)
  assert.match(label('awaiting'), /Ready/)
  assert.doesNotMatch(label('awaiting'), /Ready to merge/)
  assert.match(label('to-fix'), /Spec/)
  assert.doesNotMatch(label('to-fix'), /Standards/)
  assert.match(label('good'), /Ready to merge/)
  assert.doesNotMatch(label('good'), /Standards|Spec/)
  assert.ok(!flatten(concrete).includes('archived-23'))
  assert.ok(!flatten(concrete).includes('archived-29'))
  button('Load more').props.onClick()
  assert.ok(flatten(concrete).includes('archived-29'))

  const pending = collect(n => n.props?.['data-key'] === 'ticket:good')[0]
  button('Merge…', pending).props.onClick()
  assert.ok(button('Confirm merge'))
  actions.engineeringState = async () => { throw new Error('offline') }
  collect(n => n.type === 'select')[0].props.onChange({ target: { value: '/repos/alpha' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Boolean(button('Confirm merge')), false)
  assert.equal(collect(n => n.props?.['data-key'] === 'ticket:good').length, 0)
  assert.match(flatten(concrete).join(' '), /Could not load the project/)
  actions.engineeringState = state
  currentState = { ...currentState, tickets: [], batches: [] }
  button('Refresh').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(collect(n => n.type === 'select')[0].props.value, '/repos/alpha')
  assert.doesNotMatch(flatten(concrete).join(' '), /Could not load the project/)

  // Chinese panel: role names and the Ticket/Batch labels in a work title come through
  // the locale instead of the raw role or work ids.
  currentState = {
    ...currentState,
    roles: { ...currentState.roles,
      items: currentState.roles.items.map(item => item.id === 'implementer'
        ? { ...item, state: 'working', work: [{ kind: 'ticket', id: 'doc-update', attempt: 2, stage: 'implementation', session: 'session-impl' }] }
        : item.id === 'standards'
          ? { ...item, state: 'working', work: [{ kind: 'batch', id: 'spec-batch', attempt: 1, stage: 'review', session: 'session-standards' }] }
          : { ...item, state: 'working', work: [{ kind: 'ticket', id: 'doc-review', attempt: 1, stage: 'review', session: 'session-spec' }] }) },
  }
  const zhRefresh = collect(n => n.type === 'button' && flatten(n).join('') === 'Refresh')[0]
  await zhRefresh.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  installLocale({
    bind: () => (key, params) => {
      const text = DICTIONARY.zh[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    register: () => () => {},
    getLocale: () => ({ active: 'zh', locales: [] }),
  })
  rerender()
  const zhRows = collect(n => n.type === 'div' && n.props?.['data-role'] !== undefined)
  assert.deepEqual(zhRows.map(row => row.props['data-role']), ['main', 'implementer', 'standards', 'spec'], 'role ids stay internal')
  const roleName = row => flatten(collect(n => n.props?.className === 'bt-eng-role-name', row)[0]).join('')
  assert.match(roleName(zhRows[0]), /^主 Bot/)
  assert.equal(roleName(zhRows[1]), '实施者')
  assert.equal(roleName(zhRows[2]), '规范评审')
  assert.equal(roleName(zhRows[3]), '规格评审')
  const implWork = collect(n => n.props?.['data-session'] === 'session-impl', zhRows[1])[0]
  assert.ok(implWork, 'Implementer keeps its Session')
  assert.equal(implWork.props.title, '任务单 doc-update · session-impl')
  const standardsWork = collect(n => n.props?.['data-session'] === 'session-standards', zhRows[2])[0]
  assert.ok(standardsWork, 'Standards keeps its Session')
  assert.equal(standardsWork.props.title, '批次 spec-batch · session-standards')
  const specWork = collect(n => n.props?.['data-session'] === 'session-spec', zhRows[3])[0]
  assert.ok(specWork, 'Spec keeps its Session')
  assert.equal(specWork.props.title, '任务单 doc-review · session-spec')
})

// The literal t() scan cannot see a role label chosen at run time, a duty pulled from a
// map, or a button whose text depends on state. Render the real Chinese panel and Bot
// details instead: built-in role labels and short duties (never the model-facing duty),
// the axis on a task record, View/Hide session, and the Host roster problems. An older
// task record without an id or attempt still reads neutrally and stays openable.
test('Chinese engineering panel and Bot details localize dynamic role copy, task axes, session buttons and roster problems', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { EngineeringSection } from './src/client/engineering-panel.js'\nexport { BotTaskList } from './src/client/task-feed.js'\nexport { installLocale, DICTIONARY } from './src/client/i18n.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  // Hooks are keyed by tree position so a feed that mounts mid-list keeps its own state
  // instead of shifting the hook order of the rows after it.
  const hookStores = new Map()
  let current = null
  let concrete = null
  const expand = (node, path) => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      let store = hookStores.get(path)
      if (store === undefined) { store = { slots: [], idx: 0 }; hookStores.set(path, store) }
      store.idx = 0
      const prev = current
      current = store
      try { return expand(node.type(node.props), `${path}~`) } finally { current = prev }
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}c`) } }
  }
  let renderFn = () => null
  const rerender = () => { concrete = renderFn() }
  const effectQueue = []
  const react = {
    createContext: (initial) => ({ value: initial }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useSyncExternalStore: (_s, g) => g(),
    createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
    Fragment: 'fragment',
    useEffect(fn) { effectQueue.push(fn) },
    useLayoutEffect() {},
    useState: (init) => {
      const store = current
      const i = store.idx++
      if (!(i in store.slots)) store.slots[i] = typeof init === 'function' ? init() : init
      return [store.slots[i], (value) => { store.slots[i] = typeof value === 'function' ? value(store.slots[i]) : value; rerender() }]
    },
    useMemo: make => make(),
    useRef: (init) => { const store = current; const i = store.idx++; if (!(i in store.slots)) store.slots[i] = { current: init }; return store.slots[i] },
    useId: () => 'id',
  }
  const dom = new JSDOM('<!doctype html><body></body>')
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, document: dom.window.document, window: dom.window,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const { EngineeringSection, BotTaskList, installLocale, DICTIONARY } = mod.exports
  const collect = (match, root = concrete, out = []) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (match(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(root)
    return out
  }
  const flatten = (node, out = []) => {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    flatten(node.props?.children, out)
    return out
  }
  const text = node => flatten(node).join(' ')
  const settle = async () => { const pending = effectQueue.splice(0); for (const fn of pending) fn(); await new Promise(resolve => setTimeout(resolve, 10)); rerender() }

  const implDuty = 'Build each approved Ticket in its own isolated worktree. Follow the Matt Skills (tdd, implement), record the real test commands and results, and leave the candidate commit for the Host.'
  const standardsDuty = 'Review a fixed candidate against the repository’s documented coding standards, in a new read-only Session. Give blocking findings with a file and line.'
  const newTask = { sessionId: 'session-standards', kind: 'ticket', id: 'doc-review', attempt: 1, role: 'standards', status: 'interrupted', model: 'deepseek/deepseek-flash' }
  const oldTask = { sessionId: 'session-old', kind: 'task', role: 'review', status: 'completed' }
  const state = {
    activeRepo: '/repos/alpha', projects: [{ repo: '/repos/alpha', name: 'alpha' }],
    roles: {
      repo: '/repos/alpha', name: 'alpha', section: { id: 'sec', name: 'alpha' },
      main: { id: 'main-1', name: 'Chief', role: 'Chief of Staff', sessionId: 'session-main' },
      items: [
        { id: 'main', role: 'chief', botId: 'main-1', name: 'Chief', label: 'Chief of Staff', model: 'deepseek/deepseek-flash', state: 'ready', work: [] },
        { id: 'implementer', role: 'implementer', botId: 'bot-impl', name: 'Implementer', label: 'Implementer', model: 'deepseek/deepseek-flash', duty: implDuty, state: 'ready', work: [],
          tasks: [{ sessionId: 'session-impl', kind: 'ticket', id: 'doc-update', attempt: 2, role: 'implementer', status: 'completed', model: 'deepseek/deepseek-flash' }] },
        { id: 'standards', role: 'standards', botId: 'bot-stand', name: 'Standards', label: 'Standards', model: null, duty: standardsDuty, problem: 'No model is set for this Bot.', state: 'ready', work: [], tasks: [newTask, oldTask] },
        { id: 'verifier', role: 'verifier', botId: 'bot-ver', name: 'Verifier', label: 'Verifier', model: 'deepseek/deepseek-flash', problem: 'deepseek/deepseek-flash is not served right now.', state: 'ready', work: [] },
      ],
    },
    tickets: [], batches: [],
  }
  const openedTasks = []
  const actions = {
    engineeringState: async () => state,
    engineeringTaskPage: async () => ({ items: [], cursor: null }),
    openTaskSession: task => openedTasks.push(task),
  }
  const off = installLocale({
    bind: () => (key, params) => {
      const txt = DICTIONARY.zh[key] ?? key
      return params ? txt.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : txt
    },
    register: () => () => {},
    getLocale: () => ({ active: 'zh', locales: [] }),
  })
  try {
    renderFn = () => expand({ type: EngineeringSection, props: { owner: 'main-1', roster: { readOnly: false }, actions, run: p => Promise.resolve(p).then(() => true) } }, '0')
    rerender()
    await settle()
    const rows = collect(n => n.type === 'div' && n.props?.['data-role'] !== undefined)
    const rowOf = id => rows.find(row => row.props['data-role'] === id)
    const roleName = row => text(collect(n => n.props?.className === 'bt-eng-role-name', row)[0])
    const dutyOf = row => text(collect(n => n.props?.className === 'bt-eng-role-duty', row)[0])

    // Built-in role labels come through the locale, including the roles the literal scan never saw.
    assert.match(roleName(rowOf('main')), /^主 Bot/)
    assert.equal(roleName(rowOf('implementer')), '实施者')
    assert.equal(roleName(rowOf('standards')), '规范评审')
    assert.equal(roleName(rowOf('verifier')), '验证者')

    // The panel shows a short localized duty, never the model-facing instructions.
    assert.equal(dutyOf(rowOf('implementer')), '在隔离的 worktree 里实现每张已批准的任务单。')
    assert.equal(dutyOf(rowOf('standards')), '按仓库规范评审候选。')
    assert.doesNotMatch(text(rowOf('implementer')), /Matt Skills|Host|candidate commit/)
    assert.doesNotMatch(text(rowOf('standards')), /read-only Session|blocking findings/)

    assert.match(text(rowOf('standards')), /未完成即停止/)
    // A task record binds its real Ticket, attempt and axis, in the user's language.
    const implTaskId = collect(n => n.props?.className === 'bt-eng-mono bt-eng-task-id', rowOf('implementer'))[0]
    assert.equal(text(implTaskId), '任务单 doc-update · #2 · 实施者')
    const standardsTaskIds = collect(n => n.props?.className === 'bt-eng-mono bt-eng-task-id', rowOf('standards'))
    assert.equal(text(standardsTaskIds[0]), '任务单 doc-review · #1 · 规范评审')
    // An older record without id or attempt reads neutrally, with no undefined, and stays openable.
    assert.equal(text(standardsTaskIds[1]), '工程任务')
    assert.doesNotMatch(text(rowOf('standards')), /undefined/)
    assert.ok(collect(n => n.props?.['data-session'] === 'session-old', rowOf('standards'))[0], 'the old Session keeps its replay entry')

    // Roster problems are localized where they are shown, keeping the model name parameter.
    assert.match(text(rowOf('standards')), /这个 Bot 还没有设置模型。/)
    assert.match(text(rowOf('verifier')), /deepseek\/deepseek-flash 当前不可用。/)

    const viewBtn = collect(n => n.type === 'button' && n.props?.['data-session'] === 'session-standards', rowOf('standards'))[0]
    assert.equal(text(viewBtn), '查看会话')
    viewBtn.props.onClick()
    assert.equal(openedTasks.at(-1)?.sessionId, 'session-standards', 'the panel opens its original task in the main view')
    assert.equal(openedTasks.at(-1).botId, 'bot-stand')
    assert.equal(openedTasks.at(-1).owner, 'main-1')
    assert.equal(collect(n => n.props?.className === 'bt-task-feed').length, 0)

    // Bot details render the same task attribution and session buttons from the Bot's own history.
    hookStores.clear()
    renderFn = () => expand({ type: BotTaskList, props: { bot: { id: 'bot-stand', name: 'Standards', tasks: [newTask, oldTask] }, roster: { byId: {} }, actions } }, '0')
    rerender()
    await settle()
    assert.ok(collect(n => n.props?.className === 'bt-tag').some(node => text(node) === '未完成即停止'))
    const detailIds = collect(n => n.props?.className === 'bt-eng-mono bt-eng-task-id')
    assert.equal(text(detailIds[0]), '任务单 doc-review · #1 · 规范评审')
    assert.equal(text(detailIds[1]), '工程任务')
    const detailView = collect(n => n.type === 'button' && n.props?.['data-session'] === 'session-standards')[0]
    assert.equal(text(detailView), '查看会话')
    detailView.props.onClick()
    assert.equal(openedTasks.length, 2)
    assert.equal(openedTasks.at(-1).sessionId, 'session-standards', 'Bot details open the same task in the main view')
    assert.equal(openedTasks.at(-1).botId, 'bot-stand')
    assert.equal(collect(n => n.props?.className === 'bt-task-feed').length, 0)

  } finally {
    off()
  }
})

test('engineering state recovers an old nameless review task from the Ticket that recorded its Session', async t => {
  const { root, home, rt, call } = bootHost(t)
  await rt.bootstrap()
  const repo = makeGitRepo(root, 'replay')
  await call('engineering-project-register', { repo })
  const mainId = rt.state.mainBotIds[0]
  const before = await call('engineering-state', { owner: mainId })
  const standards = before.value.roles.items.find(item => item.id === 'standards')
  // Review tasks recorded before attribution was bound kept only their Session, across
  // an earlier rework attempt and the delivered one.
  rt.state.bots[standards.botId].tasks = [
    { sessionId: 'session-standards-old', kind: 'task', role: 'review', status: 'completed', title: 'replay-ticket standards Reviewer' },
    { sessionId: 'session-standards', kind: 'task', role: 'review', status: 'completed', title: 'replay-ticket standards Reviewer' },
  ]
  await rt.save()
  const ticketDir = join(home, 'engineering', 'replay-ticket')
  mkdirSync(ticketDir, { recursive: true })
  writeFileSync(join(ticketDir, 'state.json'), JSON.stringify({
    id: 'replay-ticket', owner: mainId, project: { repo }, base: { repo, commit: 'base' }, spec: 'Spec', body: 'Ticket',
    attempts: [
      { number: 2, runId: 'r2', status: 'rework', stage: 'review',
        sessions: { implementer: 'session-impl-old', standards: 'session-standards-old', spec: 'session-spec-old' },
        reviews: { standards: { verdict: 'rework', findings: ['fix it'] }, spec: { verdict: 'pass', findings: [] } } },
      { number: 3, runId: 'r3', status: 'delivered', stage: 'delivered',
        sessions: { implementer: 'session-impl', standards: 'session-standards', spec: 'session-spec' },
        reviews: { standards: { verdict: 'pass', findings: [] }, spec: { verdict: 'pass', findings: [] } } },
    ],
  }))
  const after = await call('engineering-state', { owner: mainId })
  const row = after.value.roles.items.find(item => item.id === 'standards')
  const [earlier, latest] = row.tasks
  assert.equal(earlier.sessionId, 'session-standards-old', 'the replay entry is kept')
  assert.equal(earlier.id, 'replay-ticket')
  assert.equal(earlier.attempt, 2, 'an earlier attempt recovers its own number')
  assert.equal(earlier.role, 'standards')
  assert.equal(latest.sessionId, 'session-standards')
  assert.equal(latest.attempt, 3)
  assert.equal(latest.role, 'standards')
  assert.equal(latest.kind, 'ticket')
})
