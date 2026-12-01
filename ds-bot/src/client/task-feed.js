import { createElement as h, useEffect, useState } from 'react'
import { ChatRows } from './cells.js'
import { t } from './i18n.js'

// The work a task Session really did, in the user's language. A settled record keeps
// its id, attempt and axis; an older record may lack them, so each part is shown only
// when it is known and the Session stays readable regardless.
const TASK_ROLE_LABEL = { implementer: 'Implementer', standards: 'Standards', spec: 'Spec', verifier: 'Verifier', merger: 'Merger', researcher: 'Researcher', prototyper: 'Prototyper', debugger: 'Debugger', architect: 'Architect' }
export function taskTitle(task) {
  const parts = []
  if (task.id != null) parts.push(`${task.kind === 'batch' ? t('Batch') : t('Ticket')} ${task.id}`)
  if (task.attempt != null) parts.push(`#${task.attempt}`)
  if (TASK_ROLE_LABEL[task.role]) parts.push(t(TASK_ROLE_LABEL[task.role]))
  return parts.length > 0 ? parts.join(' · ') : t('Engineering task')
}

// A task Session's own log, read-only: what a Bot really did on one Ticket or batch.
// Pages come from the host, newest first; the viewer never writes to the Session.
export function TaskSessionFeed({ task, roster, actions }) {
  const [view, setView] = useState({ items: [], cursor: null, loading: true, failed: false, pages: 0 })
  const sessionId = task.sessionId
  const load = (cursor) => {
    if (typeof actions?.engineeringTaskPage !== 'function') return
    setView(current => ({ ...current, loading: true, failed: false }))
    Promise.resolve(actions.engineeringTaskPage({ sessionId, cursor })).then((page) => {
      const incoming = Array.isArray(page?.items) ? page.items : []
      setView(current => ({ items: [...incoming, ...current.items], cursor: page?.cursor ?? null,
        loading: false, failed: false, pages: current.pages + 1 }))
    }).catch(() => setView(current => ({ ...current, loading: false, failed: true })))
  }
  useEffect(() => {
    setView({ items: [], cursor: null, loading: true, failed: false, pages: 0 })
    load(undefined)
  }, [sessionId])
  // The Bot speaks for this Session in the log, so its own rows carry its name.
  const viewRoster = {
    ...roster,
    byId: { ...roster?.byId, [sessionId]: roster?.byId?.[task.botId] ?? { id: task.botId, name: task.botName ?? 'Bot', color: 'gray' } },
  }
  const status = task.status ?? 'running'
  return h('div', { className: 'bt-task-feed', 'data-session': sessionId },
    h('div', { className: 'bt-eng-meta' },
      h('span', { className: 'bt-tag' }, t(status === 'running' ? 'Running' : status === 'completed' ? 'Done' : status === 'cancelled' ? 'Cancelled' : 'Failed')),
      task.model ? h('span', { className: 'bt-eng-mono' }, task.model) : null,
      h('span', { className: 'bt-eng-mono' }, sessionId)),
    h('div', { className: 'bt-eng-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: view.loading, onClick: () => load(undefined) }, t('Refresh')),
      view.cursor ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: view.loading, onClick: () => load(view.cursor) }, t('Load earlier')) : null),
    view.failed
      ? h('div', { className: 'bt-eng-err', role: 'alert' }, t('Couldn’t load this session.'))
      : view.loading && view.pages === 0
        ? h('div', { className: 'bt-note' }, t('Loading…'))
        : view.items.length === 0
          ? h('div', { className: 'bt-note' }, t('This session has no recorded messages yet.'))
          : h('div', { className: 'bt-task-log' }, h(ChatRows, { items: view.items, sessionId, roster: viewRoster, actions })))
}

export const TASK_FEED_CSS = `
.bt-task-feed{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;border:1px dashed var(--bt-line);background:var(--bt-main)}
.bt-task-log{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto}
`

// The engineering tasks one Bot worked, newest first, each readable in place. Shown
// in the Bot's own details, so the work can be opened from the Bot it belongs to.
export function BotTaskList({ bot, roster, actions }) {
  const [open, setOpen] = useState(null)
  const tasks = (bot?.tasks ?? []).slice(0, 8)
  if (tasks.length === 0) return null
  return h('div', { className: 'bt-drawer-model' },
    h('div', { className: 'bt-section-title' }, t('Engineering tasks')),
    h('div', { className: 'bt-eng-tasks' }, tasks.map(task => {
      const status = task.status ?? 'running'
      return h('div', { key: task.sessionId, className: 'bt-eng-task' },
        h('span', { className: 'bt-eng-mono bt-eng-task-id' }, taskTitle(task)),
        h('span', { className: 'bt-tag' }, t(status === 'running' ? 'Running' : status === 'completed' ? 'Done' : status === 'cancelled' ? 'Cancelled' : 'Failed')),
        h('button', {
          type: 'button', className: 'bt-soft bt-soft-sm', 'data-session': task.sessionId,
          onClick: () => setOpen(current => current === task.sessionId ? null : task.sessionId),
        }, t(open === task.sessionId ? 'Hide session' : 'View session')))
    })),
    open === null ? null : h(TaskSessionFeed, { task: tasks.find(task => task.sessionId === open) ?? { sessionId: open, botId: bot.id }, roster, actions }))
}
