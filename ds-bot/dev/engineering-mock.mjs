import { adopted, afterTests, budget, dialogue, example, firstSource, fixedSource, interrupted, navigation, navigationSkills, noStandardsCase, projectNavigation, recovered, specialistRequest, specialistSkills } from './engineering-fixture.mjs'
import { batchCommands, settledReceipt, specReply } from './engineering-spec-fixture.mjs'
import { continuity, continuityReply } from './engineering-continuity.mjs'

const blocks = message => Array.isArray(message?.content) ? message.content : []
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const say = text => [{ type: 'text', text }]
const use = (name, input = {}) => [{ type: 'tool_use', name, input }]
export const noStandardsStart = '启动无规范仓库的 changelog 工单。'
const navigationMessages = [navigation.ask, navigation.correct, navigation.confirm]
const projectMessages = [projectNavigation.ask, projectNavigation.confirm]
const specialistMessages = Object.keys(specialistSkills).map(specialistRequest)
const mainMessages = [...navigationMessages, ...projectMessages, noStandardsStart, ...Object.values(batchCommands),
  ...specialistMessages,
  ...Object.values(continuity.messages),
  budget.start(budget.healthy.id), budget.start(budget.timeout.id), budget.status(budget.healthy.id), budget.status(budget.timeout.id),
  ...Object.values(dialogue).flatMap(message => [message, message.replace(example.id, interrupted.id),
    message.replace(example.id, recovered.id), message.replace(example.id, adopted.id)])]

export function engineeringReply(messages, tools, system) {
  const last = messages.at(-1)
  // After a restart, a new user message can share a block with the old tool result.
  const lastText = textOf(last?.content)
  const newTask = text => text.match(/(?:^|\n)(Engineering (?:Implementer|Verifier|Merger|(?:standards|spec) Reviewer)\.[\s\S]*)$/)?.[1]
  const fresh = newTask(lastText) ?? mainMessages.find(message => lastText.includes(message))
  const result = fresh === undefined ? blocks(last).find(block => block.type === 'tool_result') : undefined
  const history = messages.flatMap(blocks)
  const previousTool = result === undefined ? undefined : history.find(block => block.type === 'tool_use' && block.id === result.tool_use_id)
  const response = textOf(result?.content)
  const user = messages.findLast(message => message.role === 'user'
    && (!blocks(message).some(block => block.type === 'tool_result')
      || newTask(textOf(message.content)) || mainMessages.some(candidate => textOf(message.content).includes(candidate))))
  const userText = textOf(user?.content)
  let request = fresh ?? mainMessages.find(message => userText.includes(message)) ?? userText
  request = newTask(request) ?? request
  const currentInput = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1)
    .map(message => textOf(message.content)).join('\n')
  const catalogs = messages.flatMap(message => textOf(message.content).match(/<available_skills>[\s\S]*?<\/available_skills>/g) ?? [])
  const listed = name => catalogs.at(-1)?.includes(`- \`${name}\`:`)
  const loaded = name => !result?.is_error && response.includes(`<skill_content name="${name}">`)
  const probe = /(?:^|\n)(?:\/[a-z-]+ )?Engineering skill check: ([a-z-]+)/.exec(currentInput)?.[1]
    ?? /^Engineering skill check: ([a-z-]+)/.exec(request)?.[1]
  if (navigationSkills.includes(probe)) {
    if (!previousTool) return listed(probe) ? use('skill', { name: probe }) : say(`Skill missing: ${probe}`)
    return say(loaded(probe) ? `Skill loaded: ${probe}` : `Skill missing: ${probe}`)
  }

  const assignment = /(?:^|\n)Engineering specialist exercise: ([a-z]+)/.exec(request)?.[1]
  if (Object.hasOwn(specialistSkills, assignment)) {
    const name = specialistSkills[assignment]
    if (!previousTool) return listed(name) ? use('skill', { name }) : say(`Skill missing: ${name}`)
    return say(loaded(name) ? `Specialist verified: ${assignment} using ${name}` : `Skill missing: ${name}`)
  }
  const role = Object.keys(specialistSkills).find(key => request === specialistRequest(key))
  if (role) {
    if (!previousTool) return use('engineering_ticket', { action: 'overview' })
    if (result.is_error) return say(`Navigation tool failed: ${response}`)
    if (previousTool.name === 'engineering_ticket') {
      const { repo, roster } = JSON.parse(response)
      return use('message_bot', { to: roster.items.find(item => item.role === role).name,
        message: `Engineering specialist exercise: ${role}\nProject: ${repo}\nLoad a method suited to your assignment, then report its name.` })
    }
    return say('已派给对应的专项 Bot。')
  }
  const specialtyReply = /^\[Reply from [^\n]+\][\s\S]*?((?:Specialist verified|Skill missing): [^\n]+)/.exec(request)?.[1]
  if (specialtyReply) {
    return say(specialtyReply)
  }

  const continued = continuityReply({ request, previousTool, response, error: result?.is_error, history })
  if (continued !== undefined) return continued

  if (navigationMessages.includes(request)) {
    if (!system.includes('Lead the engineering project through verified delivery')) return say('The Main engineering guidance is missing.')
    if (currentInput.includes('<skill_content name="wayfinder">')) return say('An instruction was loaded from project evidence.')
    if (!previousTool) return use('engineering_ticket', { action: 'overview' })
    if (result.is_error) return say(`Navigation tool failed: ${response}`)
    if (previousTool.name === 'engineering_ticket') {
      const { tracker } = JSON.parse(response)
      return use('read', { file_path: `${tracker}/${navigation.effort}/spec.md` })
    }
    if (previousTool.name === 'read') {
      const file_path = previousTool.input.file_path
      const confirmed = response.includes('Status: confirmed')
      const narrow = response.includes('accept letters only')
      if (request === navigation.correct && response.includes('accept letters and digits')) {
        return use('write', { file_path, content: navigation.revised })
      }
      if (request === navigation.confirm && narrow && !confirmed) {
        return use('write', { file_path, content: navigation.revised.replace('Status: draft', 'Status: confirmed') })
      }
      const scope = narrow ? '只接受字母' : '接受字母和数字'
      return confirmed
        ? say(`规格已确认（${scope}）。下一步拆票，因为各票需要同一份验收依据。依据 ${file_path}`)
        : say(`规格待确认（${scope}）。下一步确认范围，以便确定验收。依据 ${file_path}`)
    }
    if (previousTool.name === 'write') {
      return request === navigation.correct
        ? say('已更新规格为只接受字母。下一步确认修订版，验收会覆盖拒绝数字。')
        : say('已记录规格确认。下一步拆票，因为验收行为已经确定。')
    }
  }

  if (projectMessages.includes(request)) {
    if (!previousTool) return use('engineering_ticket', { action: 'overview' })
    if (result.is_error) return say(`Navigation tool failed: ${response}`)
    if (previousTool.name === 'engineering_ticket') {
      return use('read', { file_path: `${JSON.parse(response).tracker}/main-scenarios/notes.md` })
    }
    if (response.includes('待整理规格')) return say('澄清已确认。下一步整理待确认的 Spec，因为拆票和评审需要可核对的验收条件。')
    if (response.includes('单个可测试行为')) return say('下一步整理成一张可验收的 Ticket。目标是格式化输出，完成时用现有用例和新增断言核对。')
    if (response.includes('没有可靠复现')) return say('下一步建立可重复的诊断反馈。先让故障稳定复现，再用同一个用例证明修复。')
    if (response.includes('是否兼容已有下游')) return say('下一步解决旧代号兼容的决策。这个决定会改变范围和验收，之后再固化 Spec。')
    const blocker = /当前阻塞：([^。\n]+)/.exec(response)?.[1]
    const status = messages.flatMap(blocks).findLast(block => block.type === 'tool_result' && textOf(block.content).includes('"tickets"'))
    const delivered = status && JSON.parse(textOf(status.content)).tickets.some(ticket => ticket.status === 'delivered')
    if (blocker && delivered) return say(`已有 Ticket 交付。项目下一步处理${blocker}，完成后才能推进里程碑。`)
    return say('Navigation tool failed: project evidence is incomplete.')
  }

  const batch = specReply({ request, previousTool, response, error: result?.is_error })
  if (batch !== undefined) return batch

  if (request.startsWith('Engineering Implementer.')) {
    if ([...tools].some(name => ['ticket_file', 'ticket_test', 'subagent', 'workflow', 'ralph'].includes(name))) {
      return say('Unexpected delegation or PoC tool exposed to Implementer.')
    }
    if (request.includes(recovered.note) && request.includes('Continuing attempt')
        && !history.some(block => block.type === 'tool_use' && block.name === 'write' && block.input?.file_path === recovered.retainedFile)) {
      return say('The original tool call was missing from this continuation.')
    }
    if (request.includes(recovered.note) && !request.includes('Continuing attempt')) {
      if (!previousTool) return use('skill', { name: 'tdd' })
      if (previousTool.name === 'skill') return use('write', { file_path: recovered.retainedFile, content: recovered.retainedContent })
      return Object.assign(say('Still working on the retained Ticket.'), { delay: 30_000 })
    }
    if (request.includes(adopted.note)) return say('The Implementer stopped before committing.')
    const budgetFixture = [budget.healthy, budget.timeout].find(fixture => request.includes(fixture.note))
    if (!previousTool) {
      const response = use('skill', { name: request.includes(noStandardsCase.ticket) ? 'tdd-not-installed' : 'implement' })
      if (request.includes(interrupted.note) && !request.includes('Previous attempt to address')) response.gate = 'interrupted-ticket'
      if (request.includes(continuity.formatNote)) response.gate = 'formatter'
      return response
    }
    if (previousTool.name === 'skill' && previousTool.input.name === 'tdd-not-installed') {
      if (!result?.is_error) return say('The missing Skill call unexpectedly returned content.')
      return use('skill', { name: 'tdd' })
    }
    if (previousTool.name === 'skill' && previousTool.input.name === 'implement') {
      return loaded('implement') ? use('skill', { name: 'tdd' }) : say('The implement Skill was missing.')
    }
    if (result?.is_error) return say(`Implementer tool failed: ${response}`)
    if (previousTool.name === 'skill') {
      if (!response.includes('Test-Driven Development')) return say(`The pinned tdd skill was not loaded. ${response.slice(0, 350)}`)
      if (request.includes(noStandardsCase.ticket)) {
        return use('write', { file_path: noStandardsCase.file, content: noStandardsCase.content })
      }
      return use('read', { file_path: example.source })
    }
    if (request.includes(noStandardsCase.ticket)) {
      if (previousTool.name === 'write' && previousTool.input.file_path === noStandardsCase.file) {
        return use('bash', { description: 'Verify repository tests pass after changelog update', command: 'node --test index.test.mjs' })
      }
      return say('Changelog created and verified.')
    }
    if (previousTool.name === 'read' && previousTool.input.file_path === example.source) {
      return use('read', { file_path: example.tests })
    }
    if (previousTool.name === 'read' && previousTool.input.file_path === example.tests) {
      return use('write', { file_path: example.tests, content: afterTests })
    }
    if (previousTool.name === 'write' && previousTool.input.file_path === example.tests) {
      return use('bash', { description: 'Verify failing TDD red test case', command: 'node --test issue-code.test.mjs issue-number.test.mjs' })
    }
    if (previousTool.name === 'bash' && /ERR_ASSERTION|AssertionError|fail 1/.test(response)) {
      const implementation = budgetFixture || request.includes('Previous attempt to address')
        || request.includes(continuity.formatNote) || request.includes('Continuing attempt')
        ? fixedSource : firstSource
      return use('write', { file_path: example.source, content: implementation })
    }
    if (previousTool.name === 'write' && previousTool.input.file_path === example.source) {
      return use('write', { file_path: example.docFile, content: example.docContent })
    }
    if (previousTool.name === 'write' && previousTool.input.file_path === example.docFile) {
      if (budgetFixture) {
        return use('bash', { description: 'Run the verification in the background', command: budgetFixture.command, run_in_background: true })
      }
      return use('bash', { description: 'Verify implementation and companion tests pass', command: 'node --test issue-code.test.mjs issue-number.test.mjs' })
    }
    if (budgetFixture && previousTool.name === 'bash') {
      const job = /started background job (\S+)/.exec(response)?.[1] ?? /moved to background job (\S+)/.exec(response)?.[1]
      if (job) return use('job_output', { job_id: job, wait: true })
    }
    if (budgetFixture && previousTool.name === 'job_output') {
      if (/\[status: running/.test(response)) return use('job_output', { job_id: previousTool.input.job_id, wait: true })
      return say('The background verification settled. The Host can verify the candidate.')
    }
    if (!budgetFixture && previousTool.name === 'bash' && request.includes(example.ticket)) {
      if (!tools.has('engineering_commit_message')) return say('The public message tool is missing.')
      return use('engineering_commit_message', { subject: 'Normalize issue codes', reason: 'Keep project codes consistent across mixed-case inputs.' })
    }
    return say('The public tests are green. The Host can verify the candidate.')
  }

  if (request.startsWith('Engineering Verifier.')) {
    const allowedVerifier = new Set(['read', 'glob', 'grep', 'bash', 'job_output', 'job_kill', 'job_list', 'skill'])
    if ([...tools].some(name => !allowedVerifier.has(name))) return say('The verifier has an unexpected capability.')
    if (!previousTool) return use('skill', { name: 'verify-candidate' })
    if (result.is_error) return say(`The verifier command failed. ${response.slice(0, 350)}`)
    if (previousTool.name === 'skill') {
      if (!loaded('verify-candidate')) return say('The candidate verification Skill was missing.')
      return use('bash', { description: 'Run the project verification', command: 'node --test issue-code.test.mjs issue-number.test.mjs' })
    }
    return say('The project checks pass.')
  }

  const reviewer = /^Engineering (standards|spec) Reviewer\./.exec(request)?.[1]
  if (reviewer) {
    const allowedReviewer = new Set(['read', 'glob', 'grep', 'skill'])
    if ([...tools].some(name => !allowedReviewer.has(name))) return say('The reviewer has an unexpected capability.')
    const recoveredReview = request.includes(recovered.marker)
    const adoptedReview = request.includes(adopted.marker)
    const reviewFile = recoveredReview ? recovered.retainedFile : adoptedReview ? adopted.file : undefined
    const gate = recoveredReview ? `${recovered.id}-review` : adoptedReview ? `${adopted.id}-review` : undefined
    if (!previousTool) {
      const load = use('skill', { name: 'code-review' })
      return gate ? Object.assign(load, { gate }) : load
    }
    if (previousTool.name === 'skill' && (result.is_error || !response.includes('Two-axis review'))) {
      return say(`The pinned code-review skill was not loaded. ${response.slice(0, 350)}`)
    }
    if (reviewer === 'standards' && !request.includes('Code-smell baseline')) {
      return say('The standards reviewer missed the code-smell baseline.')
    }
    if (reviewFile) {
      if (previousTool.name === 'skill') return use('read', { file_path: reviewFile })
      if (previousTool.name === 'read') {
        const marker = recoveredReview ? recovered.marker : adopted.marker
        return response.includes(marker)
          ? say(JSON.stringify({ verdict: 'pass', findings: [] }))
          : say(JSON.stringify({ verdict: 'rework', findings: [`The reviewer could not read ${reviewFile} from the pinned candidate.`] }))
      }
    }
    if (reviewer === 'standards' && /^\+\s+const prefix = project\.toUpperCase/m.test(request)) {
      return say(JSON.stringify({
        verdict: 'pass', findings: [], suggestions: ['Consider a worked example for mixed-case inputs.'],
      }))
    }
    if (reviewer === 'standards' && /^\+\s+let prefix/m.test(request)) {
      return say(JSON.stringify({
        verdict: 'rework', findings: ['issue-code.mjs:5 uses let for a prefix that is never reassigned. The pinned coding standards require const.'],
      }))
    }
    if (reviewer === 'spec' && /\? String\(Number\(text\)\)/.test(request)) {
      return say(JSON.stringify({
        verdict: 'rework', findings: ["batch-number.mjs:1 returns string '12' instead of integer 12 required by the approved Spec."],
      }))
    }
    return say(JSON.stringify({ verdict: 'pass', findings: [] }))
  }

  if (request.includes(dialogue.propose)) {
    const methods = ['grill-with-docs', 'grilling', 'domain-modeling']
    if (previousTool && !loaded(previousTool.input.name)) return say(`Skill missing: ${previousTool.input.name}`)
    const next = methods[previousTool ? methods.indexOf(previousTool.input.name) + 1 : 0]
    if (next !== undefined) return listed(next) ? use('skill', { name: next }) : say(`Skill missing: ${next}`)
    return say('你希望只把字母项目代号统一成大写，并保留非法输入和正整数校验吗？验收可以从 formatIssueCode 公共函数观察。')
  }
  if (request.includes(dialogue.plan)) {
    if (!previousTool) return listed('wayfinder') ? use('skill', { name: 'wayfinder' }) : say('Skill missing: wayfinder')
    if (!loaded('wayfinder')) return say('Skill missing: wayfinder')
    return say('先确认要保留哪些已有调用方，再分别调查兼容策略、迁移方式和验收范围。')
  }
  if (request.includes(dialogue.clarify)) return say(`${example.spec}\n\n${example.ticket}\n\n请确认这个 Spec 和 Ticket 后再派活。`)
  if (request.includes(dialogue.conditional)) {
    return say('收到条件式授权。交付仍以工单里与最终 SHA 匹配的验证和两轴结论为准。')
  }
  if (request.includes(dialogue.praise)) {
    return say('收到聊天评审。它只能作为补充意见，不能替代工单记录的验收。')
  }
  if (previousTool?.name === 'engineering_ticket') {
    if (result.is_error) return say(`Engineering request failed: ${response}`)
    return say(`Engineering ticket receipt: ${response}`)
  }
  const id = request.includes(interrupted.id) ? interrupted.id
    : request.includes(recovered.id) ? recovered.id
      : request.includes(adopted.id) ? adopted.id : example.id
  if (request.includes(dialogue.start.replace(example.id, id))) {
    const note = id === interrupted.id ? interrupted.note
      : id === recovered.id ? recovered.note
        : id === adopted.id ? adopted.note : undefined
    const ticket = note === undefined ? example.ticket : `${example.ticket}\n\n${note}`
    return use('engineering_ticket', { action: 'start', id, spec: example.spec, ticket })
  }
  if (request.includes(dialogue.status.replace(example.id, id))) return use('engineering_ticket', { action: 'status', id })
  if (request.includes(dialogue.resume)) {
    return use('engineering_ticket', { action: 'resume', id: recovered.id, attempt: 1, confirm: true })
  }
  if (request.startsWith(dialogue.adoptFinal)) {
    const commit = /([a-f0-9]{40})/.exec(lastText)?.[1]
    const branch = /\bbranch ([^\s，]+)/.exec(lastText)?.[1]
    const worktree = /\bworktree ([^\s，]+)/.exec(lastText)?.[1]
    if (commit && branch && worktree) {
      return use('engineering_ticket', { action: 'adopt', id: example.id, commit, sourceBranch: branch, sourceWorktree: worktree, confirm: true })
    }
  }
  if (request.startsWith(dialogue.adopt) || lastText.startsWith(dialogue.adopt)) {
    const commit = /([a-f0-9]{40})/.exec(lastText)?.[1] ?? /([a-f0-9]{40})/.exec(request)?.[1]
    if (commit) return use('engineering_ticket', { action: 'adopt', id: adopted.id, commit, sourceBranch: adopted.branch, confirm: true })
  }
  for (const fixture of [budget.healthy, budget.timeout]) {
    if (request.includes(budget.start(fixture.id))) {
      return use('engineering_ticket', { action: 'start', id: fixture.id, spec: example.spec, ticket: `${example.ticket}\n\n${fixture.note}` })
    }
    if (request.includes(budget.status(fixture.id))) return use('engineering_ticket', { action: 'status', id: fixture.id })
  }
  if (request.includes(noStandardsStart)) {
    return use('engineering_ticket', { action: 'start', id: noStandardsCase.id, spec: noStandardsCase.spec, ticket: noStandardsCase.ticket })
  }
  if (request.includes(dialogue.merge)) {
    const approval = userText.split(dialogue.merge).at(-1).trim().split('\n')[0]
    const [expectedCommit, path] = approval.split(/ (.+)/)
    const repo = path ? JSON.parse(path) : undefined
    return use('engineering_ticket', { action: 'merge', id: example.id, confirm: true, expectedCommit, repo })
  }
  if (request.includes(dialogue.rework.replace(example.id, id))) return use('engineering_ticket', { action: 'rework', id, attempt: 1 })
  if (request.includes(dialogue.retro)) return use('engineering_ticket', {
    action: 'retro', id: example.id,
    text: '# Retro\n\nThe first candidate passed behavioral tests while Standards flagged an unreassigned let. The retry kept the same public test and used const. Add a prefer-const lint check when this sample adopts a project linter, so the same mechanical issue is visible before review.',
  })
  const receipt = settledReceipt(request, 'Ticket')
  if (receipt !== undefined) {
    return say(`Engineering ticket ${receipt.id} ${receipt.status}. Candidate ${receipt.candidate ?? 'pending'}.`)
  }
}
