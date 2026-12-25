import { createElement as h } from 'react'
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

export function taskStatus({ status = 'running' }) {
  if (status === 'running') return t('Running')
  if (status === 'completed') return t('Done')
  if (status === 'cancelled') return t('Cancelled')
  if (status === 'interrupted') return t('Stopped before finishing')
  return t('Failed')
}

// The engineering tasks one Bot worked, newest first.
export function BotTaskList({ bot, actions }) {
  const tasks = (bot?.tasks ?? []).slice(0, 8)
  if (tasks.length === 0) return null
  return h('div', { className: 'bt-drawer-model' },
    h('div', { className: 'bt-section-title' }, t('Engineering tasks')),
    h('div', { className: 'bt-eng-tasks' }, tasks.map(task => {
      return h('div', { key: task.sessionId, className: 'bt-eng-task' },
        h('span', { className: 'bt-eng-mono bt-eng-task-id' }, taskTitle(task)),
        h('span', { className: 'bt-tag' }, taskStatus(task)),
        h('button', {
          type: 'button', className: 'bt-soft bt-soft-sm', 'data-session': task.sessionId,
        onClick: () => actions.openTaskSession({ ...task, botId: bot.id, botName: bot.name }),
      }, t('View session')))
    })))
}
