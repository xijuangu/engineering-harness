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
  return { root, home, rt, call: (endpoint, payload) => rt.channelCall(endpoint, payload) }
}

function makeGitRepo(root, name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'add', '.'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local.invalid', 'commit', '-qm', 'init'])
  return realpathSync(dir)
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

  const unconfirmed = await call('engineering-ticket-merge', { id: 'ui-t1' })
  assert.equal(unconfirmed.ok, false)
  assert.match(unconfirmed.error.message, /explicit confirmation/i)

  const merged = await call('engineering-ticket-merge', { id: 'ui-t1', confirm: true })
  assert.equal(merged.ok, true, merged.error?.message)
  assert.equal(merged.value.merge.merged, commit)

  const removed = await call('engineering-project-remove', { repo: repoA })
  assert.equal(removed.ok, true)
  assert.equal(removed.value.projects.length, 1)
})

test('api/bot engineering state prepares every roster role as a real Bot of the project', async t => {
  const { root, rt, call } = bootHost(t)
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

  // Switching back shows the first project's Bots again.
  await call('engineering-project-select', { repo: repoA })
  const back = await call('engineering-state', { owner: mainId })
  assert.equal(back.value.roles.repo, repoA)
  assert.deepEqual(back.value.roles.items.map(item => item.botId), firstIds)
  assert.equal(Object.keys(rt.state.bots).length, botCount + 18)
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
      { id: 'doc-update', attempt: 1, status: 'delivered', stage: 'delivered', candidate: ticketSha, branch: 'engineering/doc-update' },
      { id: 'doc-review', attempt: 1, status: 'running', stage: 'review', branch: 'engineering/doc-review' },
    ],
    batches: [
      { id: 'spec-batch', status: 'delivered', stage: 'delivered', commit: batchSha, branch: 'engineering/spec-batch' },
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

  // Switch project via select
  const select = collect(n => n.type === 'select')[0]
  assert.ok(select, 'project selector')
  await select.props.onChange({ target: { value: '/repos/beta' } })
  assert.deepEqual(calls[0], ['select', { owner: 'main-1', repo: '/repos/beta' }])
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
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
  await addBtn.props.onClick()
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
  await confirmBtn.props.onClick()
  assert.deepEqual(calls[2], ['mergeTicket', { owner: 'main-1', id: 'doc-update', confirm: true }])

  // Two-step merge confirmation on delivered batch
  const batchRow = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  const batchMergeBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Merge…', batchRow)[0]
  assert.ok(batchMergeBtn, 'Merge button for delivered batch')
  batchMergeBtn.props.onClick()
  const updatedBatchRow = collect(n => n.props?.['data-key'] === 'batch:spec-batch')[0]
  const batchConfirmBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Confirm merge', updatedBatchRow)[0]
  await batchConfirmBtn.props.onClick()
  assert.deepEqual(calls[3], ['mergeBatch', { owner: 'main-1', id: 'spec-batch', confirm: true }])

  // Read-only plain-text diffs with explicit commit SHAs for a Ticket and a batch.
  const ticketRowBeforeDiff = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  const ticketDiffBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'View diff', ticketRowBeforeDiff)[0]
  assert.ok(ticketDiffBtn, 'ticket diff button')
  await ticketDiffBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()
  const ticketRowWithDiff = collect(n => n.props?.['data-key'] === 'ticket:doc-update')[0]
  assert.deepEqual(calls[4], ['diff', { owner: 'main-1', kind: 'ticket', id: 'doc-update' }])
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
  assert.deepEqual(calls[5], ['diff', { owner: 'main-1', kind: 'batch', id: 'spec-batch' }])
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
