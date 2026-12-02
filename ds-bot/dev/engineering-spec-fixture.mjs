const modules = [
  {
    part: 'project',
    ticket: 'Normalize an alphabetic project code.',
    baseline: 'export const parseProject = () => null\n',
    code: "export const parseProject = text => /^[a-z]+$/i.test(text) ? text.toUpperCase() : null\n",
    binding: 'parseProject',
    check: "assert.equal(parseProject('ops'), 'OPS')",
    baselineCheck: "assert.equal(parseProject('123'), null)",
  },
  {
    part: 'number',
    ticket: 'Parse positive safe integer issue numbers.',
    baseline: 'export const parseNumber = () => null\n',
    code: "export const parseNumber = text => /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null\n",
    binding: 'parseNumber',
    check: "assert.equal(parseNumber('12'), 12)",
    baselineCheck: "assert.equal(parseNumber('0'), null)",
  },
  {
    part: 'parser',
    ticket: 'Compose project and issue number via parseIssueCode.',
    baseline: 'export const parseIssueCode = () => null\n',
    code: `import { parseProject } from './batch-project.mjs'
import { parseNumber } from './batch-number.mjs'

export function parseIssueCode(text) {
  const parts = /^([a-z]+)-([0-9]+)$/i.exec(text)
  if (!parts) return null
  const project = parseProject(parts[1])
  const issue = parseNumber(parts[2])
  return project === null || issue === null ? null : { project, issue }
}
`,
    binding: 'parseIssueCode',
    check: "assert.deepEqual(parseIssueCode('ops-12'), { project: 'OPS', issue: 12 })",
    baselineCheck: "assert.equal(parseIssueCode('bad'), null)",
  },
].map(module => ({ ...module, file: `batch-${module.part}.mjs`, test: `batch-${module.part}.test.mjs` }))

const testsFor = (module, check) => `import assert from 'node:assert/strict'
import test from 'node:test'
import { ${module.binding} } from './${module.file}'

test('rejects the invalid input', () => { ${module.baselineCheck} })
${check ? `test('accepts the approved input', () => { ${check} })\n` : ''}
`

export const specFiles = Object.fromEntries(modules.flatMap(module => [
  [module.file, module.baseline],
  [module.test, testsFor(module)],
]))
specFiles['batch-compatibility.test.mjs'] = `import assert from 'node:assert/strict'
import test from 'node:test'
import { parseProject } from './batch-project.mjs'
import { parseNumber } from './batch-number.mjs'

test('combined modules expose a numeric issue number', () => {
  const project = parseProject('ops')
  const issue = parseNumber('12')
  if (project !== null && issue !== null) assert.equal(typeof issue, 'number')
})
`
export const specSources = modules.map(module => module.file)
export const specTests = [...modules.map(module => module.test), 'batch-compatibility.test.mjs']

export const batchCommands = {
  overview: '现在项目在哪一步？重启后接下来该做什么？',
  happy: '批准工单解析的三个依赖票，一起开工。',
  failure: '批准返工演练批次，按已确认的规格开工。',
  rework: '批准返工演练的编号票，重做当前第一次尝试。',
  status: '查询工单解析批次的已合入状态。',
  resume: '继续工单解析批次，复核已合入结果。',
  resumeReview: '恢复编号批次，检查现有评审结果。',
  reworkReview: '批准编号票按最终评审意见重做第二次尝试。',
  invalid: '验证这个循环依赖批次的输入。',
  duplicate: '验证这个工单编号已被批次占用。',
}

export const finalReviewFinding = 'batch-number.mjs:1 accepts a number where the public input must be text.'
export const downstreamHoldNote = 'Hold the first downstream Implementer to exercise process restart.'
const batchSpec = 'Return { project: "OPS", issue: 12 } for parseIssueCode("ops-12"). Reject malformed codes, zero and unsafe integers.'
const conflictMarker = 'Integration fixture: the first number candidate intentionally demonstrates a cross-Ticket mismatch.'

export function startArgs(id, needsRework = false) {
  const [project, number, parser] = modules.map(({ part, ticket: text }) => ({
    id: `${id}-${part}`, ticket: text, blockedBy: [],
    ...(needsRework && part === 'number' ? { review: true } : {}),
  }))
  parser.blockedBy = [project.id, number.id]
  return { action: 'start', id, spec: needsRework ? `${batchSpec}\n${conflictMarker}` : batchSpec, tickets: [project, number, parser] }
}

export function settledReceipt(request, kind) {
  const [header, summary, record] = request.split('\n', 3)
  if (!header.startsWith('[Reply from ') || !summary?.startsWith(`Engineering ${kind} settled.`) || record === undefined) return undefined
  // DSH can append session context after the receipt, including on the first turn after a restart.
  try {
    const receipt = JSON.parse(record)
    return typeof receipt?.id === 'string' ? receipt : undefined
  } catch { return undefined }
}

export function specReply({ request, previousTool, response, error }) {
  const say = text => [{ type: 'text', text }]
  const use = (name, input) => [{ type: 'tool_use', name, input }]
  if (request === batchCommands.overview) {
    if (!previousTool) return use('engineering_ticket', { action: 'overview' })
    if (error) return say(`Navigation tool failed: ${response}`)
    const { tickets, batches = [] } = JSON.parse(response)
    const next = tickets.filter(ticket => ticket.batch === undefined && ticket.status === 'interrupted')
      .map(ticket => `工单 ${ticket.id} 已中断，下一步确认返工。`)
    for (const batch of batches) {
      if (batch.status === 'interrupted') next.push(`批次 ${batch.id} 已中断，下一步恢复批次。`)
      if (batch.status === 'blocked' && batch.stage === 'review') next.push(`批次 ${batch.id} 等待评审返工。`)
    }
    return say([`Project receipt: ${response}`, ...next].join('\n'))
  }
  if (previousTool?.name === 'engineering_spec') return say(`Engineering Spec ${error ? 'request failed' : 'receipt'}: ${response}`)
  if (request === batchCommands.happy) return use('engineering_spec', startArgs('parser'))
  if (request === batchCommands.failure) return use('engineering_spec', startArgs('recover-parser', true))
  if (request === batchCommands.rework) return use('engineering_spec', { action: 'rework', id: 'recover-parser', ticketId: 'recover-parser-number', attempt: 1 })
  if (request === batchCommands.status) return use('engineering_spec', { action: 'status', id: 'parser' })
  if (request === batchCommands.resume) return use('engineering_spec', { action: 'resume', id: 'parser' })
  if (request === batchCommands.resumeReview) return use('engineering_spec', { action: 'resume', id: 'recover-parser' })
  if (request === batchCommands.reworkReview) return use('engineering_spec', { action: 'rework', id: 'recover-parser', ticketId: 'recover-parser-number', attempt: 2 })
  if (request === batchCommands.invalid) return use('engineering_spec', {
    action: 'start', id: 'cyclic', spec: batchSpec, tickets: [{ id: 'cyclic-ticket', ticket: batchSpec, blockedBy: ['cyclic-ticket'] }],
  })
  if (request === batchCommands.duplicate) return use('engineering_spec', {
    action: 'start', id: 'duplicate', spec: batchSpec, tickets: [{ id: 'parser-project', ticket: batchSpec }],
  })
  const receipt = settledReceipt(request, 'Spec')
  if (receipt !== undefined) {
    return say(`Engineering Spec ${receipt.id} ${receipt.status}. Commit ${receipt.commit ?? 'pending'}.`)
  }
  if (request.startsWith('Engineering Merger.')) {
    if (!previousTool) return use('skill', { name: 'verify-candidate' })
    if (previousTool.name === 'skill' && !error && response.includes('<skill_content name="verify-candidate">')) {
      return use('bash', { description: 'Verify the integrated parser', command: `node --test ${specTests.join(' ')}` })
    }
    return say(error ? `Combined verification failed: ${response}` : 'Combined verification is complete.')
  }
  if (!request.startsWith('Engineering Implementer.')) return
  const module = modules.find(candidate => request.includes(`\n${candidate.ticket}`))
  if (!module) return
  const wrong = module.part === 'number' && request.includes(conflictMarker) && !request.includes('Previous attempt to address')
  const guardInputType = module.part === 'number' && request.includes(finalReviewFinding)
  if (!previousTool) {
    const next = use('skill', { name: 'tdd' })
    if (wrong) next.delay = 3200
    if (module.part === 'parser' && request.includes(downstreamHoldNote) && !request.includes('Previous attempt to address')) next.gate = 'parser'
    return next
  }
  if (error) return say(`Ticket tool failed: ${response}`)
  if (previousTool.name === 'skill') return use('read', { file_path: module.file })
  if (previousTool.name === 'read' && previousTool.input.file_path === module.file) {
    return use('read', { file_path: module.test })
  }
  if (previousTool.name === 'read' && previousTool.input.file_path === module.test) {
    const check = wrong ? "assert.equal(parseNumber('12'), '12')" : module.check
    const cases = guardInputType ? `${check}\n  assert.equal(parseNumber(12), null)` : check
    return use('write', { file_path: module.test, content: testsFor(module, cases) })
  }
  if (previousTool.name === 'write' && previousTool.input.file_path === module.test) {
    return use('bash', { description: 'Verify TDD red test failure', command: `node --test ${module.test}` })
  }
  if (previousTool.name === 'bash' && /ERR_ASSERTION|AssertionError|fail 1/.test(response)) {
    let content = module.code
    if (wrong) content = module.code.replace('? Number(text)', '? String(Number(text))')
    if (guardInputType) content = module.code.replace('text => ', "text => typeof text === 'string' && ")
    return use('write', { file_path: module.file, content })
  }
  if (previousTool.name === 'write' && previousTool.input.file_path === module.file) {
    const testCmd = module.part === 'parser'
      ? `node --test ${module.test} batch-compatibility.test.mjs`
      : `node --test ${module.test}`
    return use('bash', { description: 'Verify module tests pass', command: testCmd })
  }
  return say('The Ticket tests are green.')
}
