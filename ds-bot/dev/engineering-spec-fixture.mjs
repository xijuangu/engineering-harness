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
  happy: '批准工单解析的三个依赖票，一起开工。',
  failure: '批准返工演练批次，按已确认的规格开工。',
  rework: '批准返工演练的编号票，重做当前第一次尝试。',
  status: '查询工单解析批次的已合入状态。',
  resume: '继续工单解析批次，复核已合入结果。',
  invalid: '验证这个循环依赖批次的输入。',
  duplicate: '验证这个工单编号已被批次占用。',
}

const batchSpec = 'Return { project: "OPS", issue: 12 } for parseIssueCode("ops-12"). Reject malformed codes, zero and unsafe integers.'
const conflictMarker = 'Integration fixture: the first number candidate intentionally demonstrates a cross-Ticket mismatch.'

function startArgs(id, needsRework = false) {
  const [project, number, parser] = modules.map(({ part, ticket: text, file, test }) => ({
    id: `${id}-${part}`, ticket: text, sourceFiles: [file], testFiles: [test], blockedBy: [],
  }))
  parser.blockedBy = [project.id, number.id]
  return { action: 'start', id, spec: needsRework ? `${batchSpec}\n${conflictMarker}` : batchSpec, tickets: [project, number, parser] }
}

export function specReply({ request, previousTool, response, error }) {
  const say = text => [{ type: 'text', text }]
  const use = (name, input) => [{ type: 'tool_use', name, input }]
  if (previousTool?.name === 'engineering_spec') return say(`Engineering Spec ${error ? 'request failed' : 'receipt'}: ${response}`)
  if (request === batchCommands.happy) return use('engineering_spec', startArgs('parser'))
  if (request === batchCommands.failure) return use('engineering_spec', startArgs('recover-parser', true))
  if (request === batchCommands.rework) return use('engineering_spec', { action: 'rework', id: 'recover-parser', ticketId: 'recover-parser-number', attempt: 1 })
  if (request === batchCommands.status) return use('engineering_spec', { action: 'status', id: 'parser' })
  if (request === batchCommands.resume) return use('engineering_spec', { action: 'resume', id: 'parser' })
  if (request === batchCommands.invalid) return use('engineering_spec', {
    action: 'start', id: 'cyclic', spec: batchSpec, tickets: [{ id: 'cyclic-ticket', ticket: batchSpec, blockedBy: ['cyclic-ticket'] }],
  })
  if (request === batchCommands.duplicate) return use('engineering_spec', {
    action: 'start', id: 'duplicate', spec: batchSpec, tickets: [{ id: 'parser-project', ticket: batchSpec }],
  })
  if (request.startsWith('[Reply from Engineering Harness]\nEngineering Spec settled.')) {
    const receipt = JSON.parse(request.slice(request.lastIndexOf('\n') + 1))
    return say(`Engineering Spec ${receipt.id} ${receipt.status}. Commit ${receipt.commit ?? 'pending'}.`)
  }
  if (!request.startsWith('Engineering Implementer.')) return
  const module = modules.find(candidate => request.includes(`\n${candidate.ticket}`))
  if (!module) return
  const wrong = module.part === 'number' && request.includes(conflictMarker) && !request.includes('Previous attempt to address')
  if (!previousTool) {
    const next = use('skill', { name: 'tdd' })
    if (wrong) next.delay = 3200
    return next
  }
  if (error) return say(`Ticket tool failed: ${response}`)
  if (previousTool.name === 'skill') return use('ticket_file', { action: 'read', file: module.file })
  if (previousTool.name === 'ticket_file' && previousTool.input.action === 'read') {
    const check = wrong ? "assert.equal(parseNumber('12'), '12')" : module.check
    return use('ticket_file', { action: 'write', file: module.test, content: testsFor(module, check) })
  }
  if (previousTool.name === 'ticket_file') return use('ticket_test', {})
  if (previousTool.name === 'ticket_test' && response.includes('ERR_ASSERTION')) {
    const content = wrong ? module.code.replace('? Number(text)', '? String(Number(text))') : module.code
    return use('ticket_file', { action: 'write', file: module.file, content })
  }
  return say('The Ticket tests are green.')
}
