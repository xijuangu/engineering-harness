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
    attempts: [{ number: 1, runId: 'r1', status: 'delivered', stage: 'delivered', worktree: checkout.path, branch: checkout.branch, candidate: commit }],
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

test('EngineeringSection UI registers/switches projects and guards merge behind explicit confirmation', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { EngineeringSection } from './src/client/engineering-panel.js'", resolveDir: PLUGIN },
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
  const { EngineeringSection } = mod.exports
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
  let currentState = {
    activeRepo: '/repos/alpha',
    projects: [{ repo: '/repos/alpha', name: 'alpha' }, { repo: '/repos/beta', name: 'beta' }],
    tickets: [{ id: 'doc-update', attempt: 1, status: 'delivered', stage: 'delivered', candidate: 'abcdef1234567890', branch: 'engineering/doc-update' }],
    batches: [{ id: 'spec-batch', status: 'delivered', stage: 'delivered', commit: '123456abcdef7890', branch: 'engineering/spec-batch' }],
  }
  const actions = {
    folders: async () => ({ team: '/team', picker: null, folders: [] }),
    engineeringState: async () => currentState,
    engineeringRegister: async body => { calls.push(['register', { ...body }]); return currentState },
    engineeringSelect: async body => { calls.push(['select', { ...body }]); currentState = { ...currentState, activeRepo: body.repo }; return currentState },
    engineeringRemove: async body => { calls.push(['remove', { ...body }]); return currentState },
    engineeringMergeTicket: async body => {
      calls.push(['mergeTicket', { ...body }])
      currentState = { ...currentState, tickets: [{ ...currentState.tickets[0], merged: true, merge: { mergeCommit: '9999888877776666', branch: 'main' } }] }
      return currentState
    },
    engineeringMergeBatch: async body => { calls.push(['mergeBatch', { ...body }]); return currentState },
  }
  props = { owner: 'main-1', roster: { readOnly: false }, actions, run: p => Promise.resolve(p).then(() => true) }
  renderFn = () => expand(EngineeringSection(props))
  rerender()
  while (effectQueue.length) effectQueue.shift()()
  await new Promise(resolve => setTimeout(resolve, 10))
  rerender()

  // Switch project via select
  const select = collect(n => n.type === 'select')[0]
  assert.ok(select, 'project selector')
  await select.props.onChange({ target: { value: '/repos/beta' } })
  assert.deepEqual(calls[0], ['select', { owner: 'main-1', repo: '/repos/beta' }])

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
})
