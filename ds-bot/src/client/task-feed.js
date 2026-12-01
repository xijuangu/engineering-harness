import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChatRows } from './cells.js'
import { hostText, t } from './i18n.js'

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
function TaskSessionFeed({ task, roster, actions }) {
  const [view, setView] = useState({ items: [], cursor: null, loading: true, failed: false, pages: 0 })
  const request = useRef(0)
  const sessionId = task.sessionId
  const load = (cursor) => {
    const token = ++request.current
    setView(current => ({ ...current, loading: true, failed: false }))
    Promise.resolve(actions.engineeringTaskPage({ owner: task.owner, sessionId, cursor })).then((page) => {
      if (token !== request.current) return
      const incoming = Array.isArray(page?.items) ? page.items : []
      setView(current => ({ items: cursor === undefined ? incoming : [...incoming, ...current.items], cursor: page?.cursor ?? null,
        loading: false, failed: false, pages: current.pages + 1 }))
    }).catch(() => {
      if (token === request.current) setView(current => ({ ...current, loading: false, failed: true }))
    })
  }
  useEffect(() => {
    setView({ items: [], cursor: null, loading: true, failed: false, pages: 0 })
    load(undefined)
    return () => { request.current++ }
  }, [sessionId, task.status])
  // The Bot speaks for this Session in the log, so its own rows carry its name.
  const viewRoster = {
    ...roster,
    byId: { ...roster?.byId, [sessionId]: roster?.byId?.[task.botId] ?? { id: task.botId, name: task.botName ?? 'Bot', color: 'gray' } },
  }
  const status = task.status ?? 'running'
  return h('div', { className: 'bt-task-feed', 'data-session': sessionId },
    h('div', { className: 'bt-eng-meta' },
      h('span', { className: 'bt-tag', role: 'status' }, t(status === 'running' ? 'Running' : status === 'completed' ? 'Done' : status === 'cancelled' ? 'Cancelled' : 'Failed')),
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

export function TaskSessionView({ task, roster, actions, paneLeft }) {
  const dialog = useRef(null)
  const title = useId()
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState('')
  const bot = roster.byId?.[task.botId]
  const live = bot?.tasks?.find(entry => entry.sessionId === task.sessionId)
  const current = { ...task, status: live?.status ?? task.status, model: live?.model ?? task.model }
  const canStop = current.status === 'running' && !roster.readOnly
  const stop = async () => {
    setStopping(true)
    setStopError('')
    try {
      const accepted = await actions.engineeringTaskStop({ owner: task.owner, sessionId: task.sessionId })
      if (!accepted) setStopping(false)
    } catch (error) {
      setStopping(false)
      setStopError(hostText(error?.message ?? String(error)))
    }
  }
  useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])
  return h('dialog', {
    ref: dialog, className: 'bt-task-view', style: { left: paneLeft }, 'aria-labelledby': title,
    onCancel: event => { event.preventDefault(); actions.closeTaskSession() },
  },
  h('header', { className: 'bt-task-header' },
    h('button', { type: 'button', className: 'bt-soft', onClick: actions.closeTaskSession }, t('Back to chat')),
    h('h1', { id: title }, `${bot?.name ?? task.botName ?? t('Bot')} · ${taskTitle(task)}`),
    canStop ? h('button', { type: 'button', className: 'bt-soft', disabled: stopping, onClick: stop }, t('Stop')) : null),
  stopError ? h('div', { className: 'bt-eng-err bt-task-error', role: 'alert' }, stopError) : null,
  h(TaskSessionFeed, { task: current, roster, actions }))
}

export const TASK_FEED_CSS = `
.bt-task-view{position:fixed;inset:var(--dsh-frame-chrome-top,0px) 0 0 0;width:auto;height:auto;max-width:none;max-height:none;margin:0;padding:0;border:0;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font)}
.bt-task-view[open]{display:flex;flex-direction:column}
.bt-task-view::backdrop{background:transparent}
.bt-task-header{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:12px 20px;border-bottom:1px solid var(--bt-line)}
.bt-task-header h1{flex:1;min-width:120px;margin:0;font-size:15px;font-weight:600;overflow-wrap:anywhere}
.bt-task-view button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-task-error{padding:8px 20px 0}
.bt-task-feed{display:flex;flex:1;min-height:0;flex-direction:column;gap:8px;padding:12px 20px}
.bt-task-log{display:flex;flex:1;min-height:0;flex-direction:column;gap:6px;overflow:auto;overscroll-behavior:contain}
`

// The engineering tasks one Bot worked, newest first.
export function BotTaskList({ bot, actions }) {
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
        onClick: () => actions.openTaskSession({ ...task, botId: bot.id, botName: bot.name }),
      }, t('View session')))
    })))
}
