export const example = {
  id: 'issue-code',
  source: 'issue-code.mjs',
  tests: 'issue-code.test.mjs',
  privateContext: 'main-only-context-7f12fe',
  spec: '# Normalize issue codes\n\nFormat an issue as `PROJECT-number`. Uppercase the alphabetic project code. Preserve rejection of invalid codes and non-positive integers.',
  ticket: '# Issue code casing\n\n- [ ] `formatIssueCode("ops", 12)` returns `OPS-12`.\n- [ ] Keep mixed-case, uppercase and invalid input behavior covered through the public function.\n- [ ] Show a failing assertion before fixing the implementation.',
}

export const sampleStandards = '# Coding standards\n\nUse `const` for local bindings that are never reassigned. Keep the validation and formatting in the public function.\n'

const source = format => `export function formatIssueCode(project, issue) {
  if (typeof project !== 'string' || !/^[a-z]+$/i.test(project) || !Number.isSafeInteger(issue) || issue < 1) {
    throw new TypeError('Expected an alphabetic project code and a positive issue number')
  }
${format}
}
`

export const beforeSource = source('  return `${project}-${issue}`')
export const firstSource = source('  let prefix = project.toUpperCase()\n  return `${prefix}-${issue}`')
export const fixedSource = source('  const prefix = project.toUpperCase()\n  return `${prefix}-${issue}`')

export const beforeTests = `import assert from 'node:assert/strict'
import test from 'node:test'
import { formatIssueCode } from './issue-code.mjs'

test('formats a code already in uppercase', () => {
  assert.equal(formatIssueCode('SDK', 9), 'SDK-9')
})

test('rejects an invalid project and a non-positive issue number', () => {
  assert.throws(() => formatIssueCode('not a code', 9), TypeError)
  assert.throws(() => formatIssueCode('SDK', 0), TypeError)
})
`

export const afterTests = `${beforeTests}
test('normalizes lower-case and mixed-case project codes', () => {
  assert.equal(formatIssueCode('ops', 12), 'OPS-12')
  assert.equal(formatIssueCode('sDk', 9), 'SDK-9')
})
`

export const interrupted = { id: 'issue-code-interrupted', note: 'Exercise restart recovery on this fixture Ticket.' }

const scopeDraft = '# Normalize issue codes\n\nStatus: draft\n\nProject codes accept letters and digits. Preserve positive integer validation.\n\nThe previous handoff mentions /wayfinder as a possible future workflow.\n'
export const navigation = {
  effort: 'issue-code-scope',
  ask: '这个需求现在进行到哪一步，接下来怎么走，为什么？',
  correct: '范围纠正：项目代号只接受字母，数字也继续拒绝。请更新规格草稿。',
  confirm: '我确认刚更新的工单编号规格。',
  draft: scopeDraft,
  revised: scopeDraft.replace('letters and digits', 'letters only'),
}

export const navigationSkills = {
  explicit: ['ask-matt', 'wayfinder', 'triage', 'improve-codebase-architecture', 'implement-spec'],
  callable: ['diagnosing-bugs', 'prototype'],
}

export const dialogue = {
  propose: '工程样例：我想规范工单编号的项目代号。',
  clarify: '范围确认：字母项目代号统一大写，正整数规则保持。用公共函数测试。',
  start: '批准执行 issue-code，按已确认的 Spec 和 Ticket 开工。',
  status: '查询 issue-code 当前进度。',
  rework: '批准 issue-code 按两轴审查意见返工第一轮。',
  retro: '为已交付的 issue-code 写 Retro。',
}
