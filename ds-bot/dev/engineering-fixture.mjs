export const example = {
  id: 'issue-code',
  source: 'issue-code.mjs',
  tests: 'issue-code.test.mjs',
  docFile: 'docs/issue-code.md',
  docContent: '# Issue Code Formatter\n\n`formatIssueCode(project, issue)` uppercases alphabetic project codes and validates positive integer issue numbers.\n',
  privateContext: 'main-only-context-7f12fe',
  spec: '# Normalize issue codes\n\nFormat an issue as `PROJECT-number`. Uppercase the alphabetic project code. Preserve rejection of invalid codes and non-positive integers.',
  ticket: '# Issue code casing\n\n- [ ] `formatIssueCode("ops", 12)` returns `OPS-12`.\n- [ ] Keep mixed-case, uppercase and invalid input behavior covered through the public function.\n- [ ] Document `formatIssueCode` in `docs/issue-code.md` and verify tests cleanly.',
}

export const noStandardsCase = {
  id: 'no-standards-doc',
  file: 'CHANGELOG.md',
  content: '# Changelog\n\n- Document initial utility behavior.\n',
  spec: '# Document release notes\n\nAdd a short changelog entry in `CHANGELOG.md`.',
  ticket: '# Release changelog entry\n\n- [ ] Create `CHANGELOG.md` with initial release entry and verify in git.',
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

export const recovered = {
  id: 'issue-code-recovered',
  note: 'Exercise a retained worktree on this fixture Ticket.',
  retainedFile: 'recovery-retained.md',
  retainedContent: '# Retained recovery work\n\nrecovery-retained-marker\n',
  marker: 'recovery-retained-marker',
}

export const adopted = {
  id: 'issue-code-adopted',
  note: 'Exercise a manual completion on this fixture Ticket.',
  branch: 'manual-issue-code',
  file: 'docs/issue-code-manual.md',
  content: '# Manual Issue Code Notes\n\nmanual-adoption-marker\n',
  marker: 'manual-adoption-marker',
}

export const budget = {
  healthy: {
    id: 'issue-code-budget',
    note: 'Budget fixture: collect the background verification result before answering.',
    command: 'sleep 2; node --test issue-code.test.mjs issue-number.test.mjs > .budget-verification.log 2>&1; code=$?; rm -f .budget-verification.log; exit $code',
  },
  timeout: {
    id: 'issue-code-budget-timeout',
    note: 'Budget fixture: leave the background verification running until the budget ends.',
    command: 'sleep 60; node --test issue-code.test.mjs issue-number.test.mjs > .budget-verification.log 2>&1',
  },
  start: id => `批准执行 ${id}，按已确认的 Spec 和 Ticket 开工。`,
  status: id => `查询 ${id} 当前进度。`,
}

const scopeDraft = '# Normalize issue codes\n\nStatus: draft\n\nProject codes accept letters and digits. Preserve positive integer validation.\n\nThe previous handoff mentions /wayfinder as a possible future workflow.\n'
export const navigation = {
  effort: 'issue-code-scope',
  ask: '这个需求现在进行到哪一步，接下来怎么走，为什么？',
  correct: '范围纠正：项目代号只接受字母，数字也继续拒绝。请更新规格初稿。',
  confirm: '我确认刚更新的工单编号规格。',
  draft: scopeDraft,
  revised: scopeDraft.replace('letters and digits', 'letters only'),
}

export const navigationSkills = ['ask-matt', 'wayfinder', 'triage', 'improve-codebase-architecture', 'implement-spec',
  'diagnosing-bugs', 'prototype', 'to-spec', 'to-tickets']
export const specialistSkills = {
  researcher: 'research', prototyper: 'prototype', debugger: 'diagnosing-bugs', architect: 'codebase-design',
}
export const specialistRequest = role => `请让 ${role} 在这个测试项目完成一次方法演练并回传结果。`

export const projectNavigation = {
  ask: '要把这件事做完，怎么走？',
  confirm: '我确认这份澄清记录里的需求和决策。',
  notes: '# 澄清记录\n已确认输出大写项目代号。工作跨多个会话，待整理规格。\n',
  small: '# 小改动\n单个可测试行为：修正已有格式化输出的大小写。\n',
  bug: '# 故障记录\n偶发编号格式异常。目前没有可靠复现。\n',
  decision: '# 决策地图\n待决：是否兼容已有下游保存的旧代号。\n',
  blocked: '# 项目里程碑\n当前阻塞：旧代号迁移策略。\n',
  afterHandoff: '# 项目里程碑\n当前阻塞：发布环境确认。\n',
}

export const dialogue = {
  propose: '工程样例：我想规范工单编号的项目代号。',
  plan: '我们想让多个团队共用工单编号，还没确定兼容旧编号的策略。先梳理这项长期改动的决策顺序。',
  clarify: '范围确认：字母项目代号统一大写，正整数规则保持。用公共函数测试。',
  start: '批准执行 issue-code，按已确认的 Spec 和 Ticket 开工。',
  status: '查询 issue-code 当前进度。',
  rework: '批准 issue-code 按两轴审查意见返工第一轮。',
  resume: '批准接续 issue-code-recovered 第一次尝试。',
  adopt: '采纳手工收尾提交 ',
  adoptFinal: '我选择完整保留并接回最终候选 ',
  merge: '确认将已交付的 issue-code 分支合并回当前目标分支。',
  conditional: '评审通过就合入 issue-code，不用再问我。',
  praise: '常驻 Reviewer 在聊天里说这个候选看起来没问题。',
  retro: '为已交付的 issue-code 写 Retro。',
}
