import { createElement as h, useEffect, useRef, useState } from 'react'
import { taskStatus, taskTitle } from './task-feed.js'
import { hostText, t } from './i18n.js'

const shortSha = sha => (typeof sha === 'string' && sha ? sha.slice(0, 7) : '')

function deliveryLabel(item) {
  if (item.merged) return t('Merged')
  if (item.integrated) return t('Done')
  if (item.status === 'ready') return t('Ready')
  if (item.delivery?.state === 'blocked' || item.status === 'rework') return t('Needs attention')
  if (item.status === 'delivered') return item.batch ? t('Done') : t('Ready to merge')
  if (item.status === 'blocked') return t('Blocked')
  if (item.status === 'running') return t('In progress')
  return taskStatus(item)
}

function outstandingChecks(delivery) {
  const missing = delivery?.missing ?? []
  const checks = []
  if (missing.includes('verification')) checks.push(t('Verification needed'))
  if (delivery.reviewRequested !== false) {
    if (missing.includes('standards')) checks.push(t('Standards'))
    if (missing.includes('spec')) checks.push(t('Spec'))
  }
  return checks.join(' · ')
}

function deliveryNotice(delivery) {
  if (delivery?.unavailable) {
    return h('div', { className: 'bt-eng-err' }, t('Cannot check the project branch. Restore the original Git folder and refresh.'))
  }
  if (delivery?.moved) {
    return h('div', { className: 'bt-eng-err' }, t('Branch changed. Check the new commit before merging.'), ' ',
      h('span', { className: 'bt-eng-mono', title: delivery.final }, shortSha(delivery.final)))
  }
  if (delivery?.state === 'blocked') return h('div', { className: 'bt-note' }, t('Ask Chief about the missing checks or review findings.'))
  return null
}

function DeliveryRow({ kind, item, repo, owner, actions, run, onReload, readOnly }) {
  const [approved, setApproved] = useState(null)
  const [viewing, setViewing] = useState(null)
  const [record, setDiff] = useState(null)
  const [diffError, setDiffError] = useState(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const sha = kind === 'batch' ? item.commit : item.candidate
  const mergeKey = `${kind}:${item.id}`
  const confirming = Boolean(sha) && approved === sha
  const diffOpen = Boolean(sha) && viewing === sha
  const diff = record?.sha === sha ? record : null
  const blocked = item.delivery?.state === 'blocked'
  const isDelivered = !readOnly && Boolean(sha) && item.status === 'delivered' && !item.merged && !item.batch && !blocked
  const canDiff = Boolean(sha) && Boolean(actions?.engineeringDiff)
    && (item.status === 'delivered' || item.merged === true) && (kind === 'batch' || !item.batch)
  const toggleDiff = async () => {
    if (diffOpen) {
      setViewing(null)
      return
    }
    setViewing(sha)
    if (diff !== null || diffLoading) return
    setDiffLoading(true)
    setDiffError(null)
    try {
      const result = await actions.engineeringDiff({ owner, repo, kind, id: item.id })
      if (result.sha !== sha) {
        await onReload()
        return
      }
      setDiff(result)
    } catch (error) {
      setDiffError(error?.message ?? String(error))
    } finally {
      setDiffLoading(false)
    }
  }
  const confirmMerge = async () => {
    const call = kind === 'batch' ? actions.engineeringMergeBatch : actions.engineeringMergeTicket
    const ok = await run(call({ owner, repo, id: item.id, confirm: true, expectedCommit: sha }).then(() => onReload()))
    if (ok) setApproved(null)
  }
  return h('div', { className: 'bt-eng-item', 'data-key': mergeKey },
    h('div', { className: 'bt-eng-item-head' },
      h('span', { className: 'bt-eng-item-id' }, item.id),
      h('span', { className: 'bt-tag' }, kind === 'batch' ? t('Batch') : t('Ticket')),
      h('span', { className: `bt-tag ${item.merged ? 'bt-eng-merged' : ''}`.trim() }, deliveryLabel(item))),
    item.batch ? h('div', { className: 'bt-note' }, t('Batch'), ' · ', item.batch) : null,
    blocked && item.delivery?.missing?.length
      ? h('div', { className: 'bt-eng-err' }, outstandingChecks(item.delivery))
      : null,
    deliveryNotice(item.delivery),
    item.branch || sha || item.merge?.mergeCommit
      ? h('div', { className: 'bt-eng-meta' },
          item.branch ? h('span', { className: 'bt-eng-mono' }, item.branch) : null,
          sha ? h('span', { className: 'bt-eng-mono' }, shortSha(sha)) : null,
          item.merge?.mergeCommit ? h('span', { className: 'bt-eng-mono' }, `-> ${shortSha(item.merge.mergeCommit)}`) : null)
      : null,
    item.error ? h('div', { className: 'bt-eng-err' }, item.error) : null,
    canDiff
      ? h('div', { className: 'bt-eng-actions' },
          h('button', {
            type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': diffOpen,
            onClick: () => { void toggleDiff() },
          }, t(diffOpen ? 'Hide diff' : 'View diff')))
      : null,
    diffOpen
      ? h('div', { className: 'bt-eng-diff' },
          h('div', { className: 'bt-eng-meta' },
            h('span', null, t('Commit')),
            h('span', { className: 'bt-eng-mono' }, diff?.sha ?? sha)),
          diffLoading
            ? h('div', { className: 'bt-note' }, t('Loading…'))
            : diffError
              ? h('div', { className: 'bt-eng-err', role: 'alert' }, t(diffError))
              : diff ? h('pre', { className: 'bt-eng-patch' }, diff.diff) : null)
      : null,
    isDelivered && !confirming
      ? h('div', { className: 'bt-eng-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setApproved(sha) }, t('Merge…')))
      : null,
    isDelivered && confirming
      ? h('div', { className: 'bt-eng-actions' },
          h('span', { className: 'bt-eng-mono' }, sha),
          h('span', { className: 'bt-eng-mono' }, item.targetBranch ? `${repo} → ${item.targetBranch}` : repo),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-eng-confirm', onClick: confirmMerge }, t('Confirm merge')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setApproved(null) }, t('Cancel')))
      : null)
}

// The task a Bot worked, read back from its own Session: the real work behind a role,
// not a copy kept in this panel.
function TaskRow({ task, onOpen }) {
  return h('div', { className: 'bt-eng-task' },
    h('span', { className: 'bt-eng-mono bt-eng-task-id' }, taskTitle(task)),
    h('span', { className: 'bt-tag' }, taskStatus(task)),
    task.model ? h('span', { className: 'bt-eng-mono bt-eng-task-model' }, task.model) : null,
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-session': task.sessionId, onClick: onOpen }, t('View session')))
}

// The built-in role's own label and a one-line duty, in the user's language. The Bot's
// detailed instructions stay in its settings and task prompts; its chosen name stays its name.
const ROLE_COPY = {
  main: { label: 'Main Bot', duty: 'Leads this project in this chat.' },
  implementer: { label: 'Implementer', duty: 'Builds each approved Ticket in an isolated worktree.' },
  standards: { label: 'Standards', duty: 'Reviews candidates against repository standards.' },
  spec: { label: 'Spec', duty: 'Reviews candidates against the approved Spec.' },
  verifier: { label: 'Verifier', duty: 'Re-runs the project verification on a brought-back candidate.' },
  merger: { label: 'Merger', duty: 'Integrates a batch and hands back the combined verification.' },
  researcher: { label: 'Researcher', duty: 'Investigates facts and hands back findings with sources.' },
  prototyper: { label: 'Prototyper', duty: 'Builds an observable prototype for a design decision.' },
  debugger: { label: 'Debugger', duty: 'Reproduces a failure and hands back the diagnosis.' },
  architect: { label: 'Architect', duty: 'Proposes evidence-based structural improvements.' },
}
function rolePlain(item) {
  if (item.id === 'main') return 'Main Bot'
  const builtin = ROLE_COPY[item.id]
  if (builtin === undefined) return item.label ?? item.name
  // A role label the user changed is their own text; only the built-in default is localized.
  return item.label && item.label !== builtin.label ? item.label : builtin.label
}
function roleLabel(item) {
  return t(rolePlain(item))
}

// One engineering role: the real Bot behind it, the model it runs with, what it is
// doing now, and the Sessions of its work, readable here as they really ran.
function RoleRow({ item, owner, actions }) {
  const working = item.state === 'working'
  const duty = ROLE_COPY[item.id] ? t(ROLE_COPY[item.id].duty) : ''
  const tasks = (item.tasks ?? []).slice(0, 4)
  const work = item.work ?? []
  const openTask = task => actions.openTaskSession({ ...task, owner, botId: task.botId ?? item.botId, botName: item.name })
  return h('div', {
    className: `bt-eng-role ${working ? 'bt-eng-role-working' : ''}`.trim(),
    'data-role': item.id, 'data-state': item.state,
  },
    h('div', { className: 'bt-eng-role-copy' },
      h('div', { className: 'bt-eng-role-name' },
        roleLabel(item),
        rolePlain(item) !== item.name ? h('span', { className: 'bt-chip bt-eng-role-bot' }, item.name) : null),
      h('div', { className: 'bt-eng-role-duty' }, duty),
      item.model ? h('div', { className: 'bt-eng-meta' }, h('span', { className: 'bt-eng-mono' }, item.model)) : null,
      item.problem ? h('div', { className: 'bt-eng-err', role: 'alert' }, hostText(item.problem)) : null),
    h('div', { className: 'bt-eng-role-state' }, h('span', { className: 'bt-tag' }, working ? t('Working') : t('Ready'))),
    work.length > 0
      ? h('div', { className: 'bt-eng-role-worklist' }, work.map((entry, index) => h('button', {
          key: `${entry.kind}:${entry.id}:${index}`, type: 'button', className: 'bt-eng-mono bt-eng-role-work',
          'data-session': entry.session,
          title: entry.session ? `${entry.kind === 'batch' ? t('Batch') : t('Ticket')} ${entry.id} · ${entry.session}` : undefined,
          onClick: entry.session ? () => openTask({ sessionId: entry.session, botId: entry.botId ?? item.botId, botName: item.name,
            status: 'running', kind: entry.kind, id: entry.id, attempt: entry.attempt, role: item.id, model: item.model }) : undefined,
        }, `${entry.id}${entry.attempt === undefined ? '' : ` · #${entry.attempt}`}`)))
      : null,
    tasks.length > 0
      ? h('div', { className: 'bt-eng-tasks' }, tasks.map(task => h(TaskRow, {
          key: task.sessionId, task, onOpen: () => openTask(task),
        })))
      : null)
}

export function EngineeringSection({ owner, roster, actions, run }) {
  const [snapshot, setSnapshot] = useState(null)
  const data = snapshot?.owner === owner ? snapshot?.data : null
  const latest = useRef(0)
  const [draft, setDraft] = useState('')
  const [page, setPage] = useState(null)
  const readOnly = roster?.readOnly === true
  const load = async () => {
    // A refresh may finish after selection or a newer roster revision.
    const request = ++latest.current
    try {
      const next = await actions.engineeringState(owner)
      if (request === latest.current) setSnapshot({ owner, data: next })
    } catch {
      if (request === latest.current) setSnapshot({ owner, data: null })
    }
  }
  const reloadProject = () => {
    // Selection is already committed even if the next state request fails.
    setSnapshot(null)
    setPage(null)
    return load()
  }

  useEffect(() => {
    if (actions?.engineeringState) void load()
  }, [owner, roster?.revision])

  const projects = data?.projects ?? []
  const activeRepo = data?.activeRepo ?? ''
  const roles = data?.roles ?? null
  const tickets = data?.tickets ?? []
  const batches = data?.batches ?? []
  const limit = page?.repo === activeRepo ? page.limit : 24
  const rows = [...batches.map(item => ({ item, kind: 'batch' })), ...tickets.map(item => ({ item, kind: 'ticket' }))]
  const historical = ({ item }) => item.merged || item.integrated || (item.batch && item.status === 'delivered')
  const current = rows.filter(row => !historical(row))
  const history = rows.filter(historical)
  const visible = [...current, ...history.slice(0, limit)]

  const selectProject = (repo) => {
    if (!repo || repo === activeRepo) return
    void run(actions.engineeringSelect({ owner, repo }).then(reloadProject))
  }
  const addProject = () => {
    const repo = draft.trim()
    if (!repo) return
    return run(actions.engineeringRegister({ owner, repo }).then(async () => {
      setDraft('')
      await reloadProject()
    }))
  }
  const removeActive = () => {
    if (!activeRepo) return
    void run(actions.engineeringRemove({ owner, repo: activeRepo }).then(reloadProject))
  }

  const header = h('div', { className: 'bt-eng-head' },
    h('div', { className: 'bt-section-title' }, t('Engineering project')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void load() } }, t('Refresh')))
  if (!data) return h('div', { className: 'bt-eng' }, header,
    snapshot?.owner === owner
      ? h('div', { className: 'bt-eng-err', role: 'alert' }, t('Could not load the project. Refresh to try again.'))
      : h('div', { className: 'bt-note' }, t('Loading…')))
  return h('div', { className: 'bt-eng' }, header,
    projects.length > 0
      ? h('div', { className: 'bt-eng-row' },
          h('select', {
            className: 'bt-select bt-eng-select', 'aria-label': t('Engineering project'), value: activeRepo,
            disabled: readOnly, onChange: event => selectProject(event.target.value),
          }, activeRepo ? null : h('option', { value: '' }, t('No engineering project selected.')), projects.map(project => h('option', { key: project.repo, value: project.repo }, `${project.name} — ${project.repo}`))),
          activeRepo && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Remove project'), onClick: removeActive }, t('Remove')) : null)
      : h('div', { className: 'bt-note' }, t('No engineering project selected.')),
    !readOnly
      ? h('div', { className: 'bt-eng-add' },
          h('input', {
            className: 'bt-input bt-eng-input', value: draft, spellCheck: false,
            'aria-label': t('Project repository path'), placeholder: t('Project repository path'),
            onChange: event => setDraft(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void addProject() },
          }),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: draft.trim() === '', onClick: () => { void addProject() } }, t('Add project')))
      : null,
    roles
      ? h('div', { className: 'bt-eng-roles' },
          h('div', { className: 'bt-eng-head' },
            h('div', { className: 'bt-section-title' }, t('Engineering roles')),
            h('span', { className: 'bt-eng-mono bt-eng-role-project' }, roles.section?.name ?? (roles.name || roles.repo))),
          roles.items.map(item => h(RoleRow, { key: item.id, item, owner, actions })),
          h('div', { className: 'bt-note' }, t('These are real Bots in the sidebar. Open a Bot to set its model, role instructions and history; each Ticket runs in its own task Session with the Bot’s identity.')))
      : null,
    h('div', { className: 'bt-section-title bt-eng-sub' }, t('Tickets & Batches')),
    tickets.length === 0 && batches.length === 0
      ? h('div', { className: 'bt-note' }, t('No tickets or batches yet.'))
      : h('div', { className: 'bt-eng-list' },
          visible.map(({ item, kind }) => h(DeliveryRow, {
            key: JSON.stringify([owner, activeRepo, kind, item.id, item.attempt, item.candidate ?? item.commit, item.delivery?.final, item.targetBranch]),
            readOnly, kind, item, repo: activeRepo, owner, actions, run, onReload: load,
          })),
          history.length > limit
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setPage({ repo: activeRepo, limit: limit + 24 }) }, t('Load more'))
            : null))

}

export function EngineeringPage({ roster, actions, run, Section }) {
  const owner = roster?.mainBotIds?.[0] ?? roster?.mainBotId
  return h(Section, { title: t('Engineering') },
    h('div', { className: 'bt-eng-page' },
      h(EngineeringSection, { owner, roster, actions, run })))
}

export const ENGINEERING_CSS = `
.bt-eng{display:flex;flex-direction:column;gap:8px}
.bt-eng-page{padding:12px 14px}
.bt-eng-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-eng-row,.bt-eng-add,.bt-eng-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-eng-select,.bt-eng-input{flex:1;min-width:0}
.bt-eng-sub{margin-top:4px}
.bt-eng-roles{display:flex;flex-direction:column;gap:6px}
.bt-eng-role{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 10px;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line)}
.bt-eng-role-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.bt-eng-role-name{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:var(--bt-ink)}
.bt-eng-role-bot{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-eng-role-duty{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-eng-role-state{display:flex;flex-direction:column;align-items:flex-end;gap:2px;flex-shrink:0}
.bt-eng-role-worklist{display:flex;flex-direction:column;align-items:flex-end;gap:2px;flex-basis:100%}
.bt-eng-role-work{font-size:11px;line-height:16px;color:var(--bt-ink-2);max-width:220px;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:0;background:none;padding:0;cursor:pointer}
.bt-eng-role-working .bt-tag{color:var(--bt-green)}
.bt-eng-role-project{font-size:11px;color:var(--bt-ink-3);max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-eng-tasks{display:flex;flex-direction:column;gap:4px;flex-basis:100%}
.bt-eng-task{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--bt-ink-2)}
.bt-eng-task-id{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-eng-task-model{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-eng-list{display:flex;flex-direction:column;gap:6px}
.bt-eng-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line)}
.bt-eng-item-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-eng-item-id{font-weight:600;color:var(--bt-ink);margin-right:auto}
.bt-eng-meta{display:flex;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--bt-ink-2)}
.bt-eng-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
.bt-eng-merged{color:var(--bt-green)}
.bt-eng-confirm{color:var(--bt-accent-ink);background:var(--bt-accent)}
.bt-eng-err{font-size:12px;color:var(--bt-danger)}
.bt-eng-diff{display:flex;flex-direction:column;gap:4px}
.bt-eng-patch{margin:0;padding:8px 10px;border-radius:8px;border:1px solid var(--bt-line);background:var(--bt-main);color:var(--bt-ink);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:320px;overflow:auto}
`
