import { afterTests, dialogue, example, firstSource, fixedSource, interrupted } from './engineering-fixture.mjs'

const blocks = message => Array.isArray(message?.content) ? message.content : []
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const say = text => [{ type: 'text', text }]
const use = (name, input = {}) => [{ type: 'tool_use', name, input }]
const file = (action, path, content) => use('ticket_file', { action, file: path, ...(content === undefined ? {} : { content }) })

export function engineeringReply(messages, tools) {
  const last = messages.at(-1)
  const result = blocks(last).find(block => block.type === 'tool_result')
  const previousTool = result === undefined ? undefined : messages.flatMap(blocks).find(block => block.type === 'tool_use' && block.id === result.tool_use_id)
  const response = textOf(result?.content)
  const user = messages.findLast(message => message.role === 'user' && !blocks(message).some(block => block.type === 'tool_result'))
  const request = textOf(user?.content)

  if (request.startsWith('Engineering Implementer.')) {
    if (!previousTool) {
      const response = use('skill', { name: 'tdd' })
      if (request.includes(interrupted.note) && !request.includes('Previous attempt to address')) response.delay = 5000
      return response
    }
    if (previousTool.name === 'skill') {
      if (result.is_error || !response.includes('Test-Driven Development')) return say(`The pinned tdd skill was not loaded. ${response.slice(0, 350)}`)
      return file('read', example.source)
    }
    if (previousTool.name === 'ticket_file' && previousTool.input.action === 'read') {
      return file('write', example.source, fixedSource)
    }
    if (previousTool.name === 'ticket_file' && previousTool.input.file === example.source && /Record a failing assertion/.test(response)) {
      return file('write', example.tests, afterTests)
    }
    if (previousTool.name === 'ticket_file') return use('ticket_test')
    if (previousTool.name === 'ticket_test' && /ERR_ASSERTION/.test(response)) {
      const implementation = request.includes('Previous attempt to address') ? fixedSource : firstSource
      return file('write', example.source, implementation)
    }
    return say('The public tests are green. The Host can verify the candidate.')
  }

  const reviewer = /^Engineering (standards|spec) Reviewer\./.exec(request)?.[1]
  if (reviewer) {
    if ([...tools].some(name => name !== 'skill')) return say('The reviewer has an unexpected capability.')
    if (!previousTool) return use('skill', { name: 'code-review' })
    if (result.is_error || !response.includes('Two-axis review')) return say(`The pinned code-review skill was not loaded. ${response.slice(0, 350)}`)
    const needsChange = reviewer === 'standards' && /^\+\s+let prefix/m.test(request)
    return say(JSON.stringify(needsChange ? {
      verdict: 'rework', findings: ['issue-code.mjs:5 uses let for a prefix that is never reassigned. The pinned coding standards require const.'],
    } : { verdict: 'pass', findings: [] }))
  }

  if (request.includes(dialogue.propose)) {
    if (!previousTool) return use('skill', { name: 'grilling' })
    if (result.is_error) return say('The pinned interview skill was not loaded.')
    return say('你希望只把字母项目代号统一成大写，并保留非法输入和正整数校验吗？验收可以从 formatIssueCode 公共函数观察。')
  }
  if (request.includes(dialogue.clarify)) return say(`${example.spec}\n\n${example.ticket}\n\n请确认这个 Spec 和 Ticket 后再派活。`)
  if (previousTool?.name === 'engineering_ticket') {
    if (result.is_error) return say(`Engineering request failed: ${response}`)
    return say(`Engineering ticket receipt: ${response}`)
  }
  const id = request.includes(interrupted.id) ? interrupted.id : example.id
  if (request.includes(dialogue.start.replace(example.id, id))) {
    const ticket = id === interrupted.id ? `${example.ticket}\n\n${interrupted.note}` : example.ticket
    return use('engineering_ticket', { action: 'start', id, spec: example.spec, ticket })
  }
  if (request.includes(dialogue.status.replace(example.id, id))) return use('engineering_ticket', { action: 'status', id })
  if (request.includes(dialogue.rework.replace(example.id, id))) return use('engineering_ticket', { action: 'rework', id, attempt: 1 })
  if (request.includes(dialogue.retro)) return use('engineering_ticket', {
    action: 'retro', id: example.id,
    text: '# Retro\n\nThe first candidate passed behavioral tests while Standards flagged an unreassigned let. The retry kept the same public test and used const. Add a prefer-const lint check when this sample adopts a project linter, so the same mechanical issue is visible before review.',
  })
  if (request.startsWith('[Reply from Engineering Harness]')) {
    const receipt = JSON.parse(request.slice(request.lastIndexOf('\n') + 1))
    return say(`Engineering ticket ${receipt.id} ${receipt.status}. Candidate ${receipt.candidate ?? 'pending'}.`)
  }
}
