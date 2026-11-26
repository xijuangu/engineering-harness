import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'

const shortSha = sha => (typeof sha === 'string' && sha ? sha.slice(0, 7) : '')

function DeliveryRow({ kind, item, owner, actions, run, onReload }) {
  const [confirming, setConfirming] = useState(false)
  const [diffOpen, setDiffOpen] = useState(false)
  const [diff, setDiff] = useState(null)
  const [diffError, setDiffError] = useState(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const sha = kind === 'batch' ? item.commit : item.candidate
  const mergeKey = `${kind}:${item.id}`
  const isDelivered = item.status === 'delivered' && !item.merged
  const canDiff = Boolean(sha) && Boolean(actions?.engineeringDiff)
    && (item.status === 'delivered' || item.merged === true) && (kind === 'batch' || !item.batch)
  const toggleDiff = async () => {
    if (diffOpen) {
      setDiffOpen(false)
      return
    }
    setDiffOpen(true)
    if (diff !== null || diffLoading) return
    setDiffLoading(true)
    setDiffError(null)
    try {
      setDiff(await actions.engineeringDiff({ owner, kind, id: item.id }))
    } catch (error) {
      setDiffError(error?.message ?? String(error))
    } finally {
      setDiffLoading(false)
    }
  }
  const confirmMerge = async () => {
    const call = kind === 'batch' ? actions.engineeringMergeBatch : actions.engineeringMergeTicket
    const ok = await run(call({ owner, id: item.id, confirm: true }).then(() => onReload()))
    if (ok) setConfirming(false)
  }
  return h('div', { className: 'bt-eng-item', 'data-key': mergeKey },
    h('div', { className: 'bt-eng-item-head' },
      h('span', { className: 'bt-eng-item-id' }, item.id),
      h('span', { className: 'bt-tag' }, kind === 'batch' ? t('Batch') : t('Ticket')),
      h('span', { className: `bt-tag ${item.merged ? 'bt-eng-merged' : ''}`.trim() }, item.merged ? t('Merged') : item.status)),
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
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirming(true) }, t('Merge…')))
      : null,
    isDelivered && confirming
      ? h('div', { className: 'bt-eng-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-eng-confirm', onClick: confirmMerge }, t('Confirm merge')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirming(false) }, t('Cancel')))
      : null)
}

const ROLE_LABEL = {
  main: () => t('Main Bot'),
  implementer: () => t('Implementer'),
  standards: () => t('Standards'),
  spec: () => t('Spec'),
}

const ROLE_DUTY = {
  main: () => t('Leads this project in the Main chat.'),
  implementer: () => t('Builds each approved Ticket in an isolated worktree.'),
  standards: () => t('Reviews candidates against repository standards.'),
  spec: () => t('Reviews candidates against the approved Spec.'),
}

function RoleRow({ item, main }) {
  const working = item.state === 'working'
  const name = ROLE_LABEL[item.id]?.() ?? item.id.charAt(0).toUpperCase() + item.id.slice(1)
  const duty = ROLE_DUTY[item.id]?.() ?? ''
  return h('div', {
    className: `bt-eng-role ${working ? 'bt-eng-role-working' : ''}`.trim(),
    'data-role': item.id, 'data-state': item.state,
  },
    h('div', { className: 'bt-eng-role-copy' },
      h('div', { className: 'bt-eng-role-name' },
        name,
        item.id === 'main' && main?.name ? h('span', { className: 'bt-chip bt-eng-role-bot' }, main.name) : null),
      h('div', { className: 'bt-eng-role-duty' }, duty)),
    h('div', { className: 'bt-eng-role-state' },
      h('span', { className: 'bt-tag' }, working ? t('Working') : t('Ready')),
      (item.work ?? []).map((entry, index) => h('span', {
        key: `${entry.kind}:${entry.id}:${index}`, className: 'bt-eng-mono bt-eng-role-work',
        'data-session': entry.session, title: entry.session ? `${entry.kind === 'batch' ? t('Batch') : t('Ticket')} ${entry.id} · ${entry.session}` : undefined,
      }, `${entry.id}${entry.attempt === undefined ? '' : ` · #${entry.attempt}`}`))))
}

export function EngineeringSection({ owner, roster, actions, run }) {
  const [data, setData] = useState(null)
  const [draft, setDraft] = useState('')
  const readOnly = roster?.readOnly === true
  const load = () => Promise.resolve(actions?.engineeringState?.(owner)).then(next => {
    if (next) setData(next)
    return next
  }).catch(() => undefined)

  useEffect(() => {
    if (actions?.engineeringState) void load()
  }, [owner, roster?.revision])

  const projects = data?.projects ?? []
  const activeRepo = data?.activeRepo ?? ''
  const roles = data?.roles ?? null
  const tickets = data?.tickets ?? []
  const batches = data?.batches ?? []

  const selectProject = (repo) => {
    if (!repo || repo === activeRepo) return
    void run(actions.engineeringSelect({ owner, repo }).then(load))
  }
  const addProject = () => {
    const repo = draft.trim()
    if (!repo) return
    return run(actions.engineeringRegister({ owner, repo }).then(async () => {
      setDraft('')
      await load()
    }))
  }
  const removeActive = () => {
    if (!activeRepo) return
    void run(actions.engineeringRemove({ owner, repo: activeRepo }).then(load))
  }

  return h('div', { className: 'bt-eng' },
    h('div', { className: 'bt-eng-head' },
      h('div', { className: 'bt-section-title' }, t('Engineering project')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void load() } }, t('Refresh'))),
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
            h('span', { className: 'bt-eng-mono bt-eng-role-project' }, roles.name || roles.repo)),
          roles.items.map(item => h(RoleRow, { key: item.id, item, main: roles.main })),
          h('div', { className: 'bt-note' }, t('Implementer and reviewer Sessions belong to the selected project; they are not team Bots in the sidebar.')))
      : null,
    h('div', { className: 'bt-section-title bt-eng-sub' }, t('Tickets & Batches')),
    tickets.length === 0 && batches.length === 0
      ? h('div', { className: 'bt-note' }, t('No tickets or batches yet.'))
      : h('div', { className: 'bt-eng-list' },
          batches.map(item => h(DeliveryRow, { key: `b:${item.id}`, kind: 'batch', item, owner, actions, run, onReload: load })),
          tickets.map(item => h(DeliveryRow, { key: `t:${item.id}`, kind: 'ticket', item, owner, actions, run, onReload: load }))))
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
.bt-eng-role-work{font-size:11px;line-height:16px;color:var(--bt-ink-2);max-width:160px;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-eng-role-working .bt-tag{color:var(--bt-green)}
.bt-eng-role-project{font-size:11px;color:var(--bt-ink-3);max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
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
