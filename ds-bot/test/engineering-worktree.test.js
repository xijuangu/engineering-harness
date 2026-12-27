import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as worktree from '../src/host/engineering-worktree.js'

const { openCheckout, projectBase, mergeDelivered } = worktree

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

const defaultFiles = { 'index.mjs': 'export const value = 1\n', 'CODING_STANDARDS.md': 'Use const for fixed values.\n' }

async function fixtureHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-ticket-git-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

async function seedProject(home, files = defaultFiles) {
  const repo = join(home, 'project')
  await mkdir(repo)
  for (const [name, content] of Object.entries(files)) {
    const target = join(repo, name)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  git(repo, 'init', '-q')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Initial fixture')
  return { repo, worktrees: join(home, 'worktrees') }
}

async function project(t, files) {
  const home = await fixtureHome(t)
  const config = await seedProject(home, files)
  const base = await projectBase(config)
  return { config, base, home }
}

async function lineEndingClone(t, { global = '[core]\n  autocrlf = true\n', system = '', files, attributes } = {}) {
  const home = await fixtureHome(t)
  const settings = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'settings'),
    GIT_CONFIG_GLOBAL: join(home, 'user.gitconfig'),
    GIT_CONFIG_SYSTEM: join(home, 'system.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '0',
  }
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    process.env[key] = value
  }
  const config = await seedProject(home, files)
  await writeFile(settings.GIT_CONFIG_SYSTEM, system)
  await writeFile(settings.GIT_CONFIG_GLOBAL, global)
  if (attributes) {
    const target = join(home, attributes.path ?? 'settings/git/attributes')
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, attributes.content)
  }
  const repo = join(home, 'clone')
  git(config.repo, 'clone', '-q', '--no-local', config.repo, repo)
  return { repo, worktrees: config.worktrees }
}

test('a clean clone using global CRLF conversion can merge its approved candidate', async t => {
  const config = await lineEndingClone(t)
  const base = await projectBase(config)
  const target = join(base.repo, 'index.mjs')
  assert.equal(await readFile(target, 'utf8'), 'export const value = 1\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
  const checkout = await openCheckout(config, base, 'change-value')
  await checkout.write('index.mjs', 'export const value = 2\n')
  const { commit } = await checkout.commit()
  const merged = await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(git(base.repo, 'rev-parse', 'HEAD^2'), commit)
  assert.equal(merged.merged, commit)
  assert.equal(await readFile(target, 'utf8'), 'export const value = 2\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

async function ageFile(path) {
  // With an older mtime Git may reuse the working copy when checking the staged diff.
  const earlier = new Date('2020-01-01')
  await utimes(path, earlier, earlier)
}

test('a CRLF editor does not add an unchanged file or carriage returns to a candidate', async t => {
  const config = await lineEndingClone(t)
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'edit')
  await checkout.write('index.mjs', 'export const value = 1\r\n')
  await checkout.write('guide.txt', 'one\r\ntwo\r\n')
  await ageFile(join(checkout.path, 'guide.txt'))
  assert.deepEqual(await checkout.changes(), ['guide.txt'])
  const { commit, diff } = await checkout.commit()
  assert.equal(git(base.repo, 'diff', '--name-only', base.commit, commit), 'guide.txt')
  assert.equal(git(base.repo, 'show', `${commit}:guide.txt`), 'one\ntwo')
  assert.match(diff, /\+one\n\+two\n/)
  await checkout.verifyCandidate(commit)
})

test('a worktree follows system CRLF, explicit file attributes and a repository override', async t => {
  const config = await lineEndingClone(t, {
    system: '[core]\n  autocrlf = true\n', global: '',
    files: { '.gitattributes': '*.sh text eol=lf\n', 'build.sh': 'echo ok\n', 'guide.txt': 'one\ntwo\n' },
  })
  const base = await projectBase(config)
  const first = await openCheckout(config, base, 'first')
  assert.equal(await first.read('guide.txt'), 'one\r\ntwo\r\n')
  assert.equal(await first.read('build.sh'), 'echo ok\n')
  git(base.repo, 'config', '--local', 'core.autocrlf', 'input')
  const second = await openCheckout(config, base, 'second')
  assert.equal(await second.read('guide.txt'), 'one\ntwo\n')
  await second.write('guide.txt', 'one\r\nthree\r\n')
  const { commit } = await second.commit()
  assert.equal(git(base.repo, 'show', `${commit}:guide.txt`), 'one\nthree')
})

async function branchRules(repo, branch, autocrlf) {
  await writeFile(join(repo, '.git', 'branch.inc'), `[core]\n  autocrlf = ${autocrlf}\n`)
  git(repo, 'config', '--local', `includeIf.onbranch:${branch}.path`, './branch.inc')
}

test('branch-specific LF checkout keeps unchanged files out of the candidate and the merge', async t => {
  const config = await lineEndingClone(t)
  const base = await projectBase(config)
  await branchRules(base.repo, 'engineering/**', false)
  const checkout = await openCheckout(config, base, 'lf')
  assert.deepEqual(await checkout.changes(), [])
  assert.equal(await checkout.read('index.mjs'), defaultFiles['index.mjs'])
  await checkout.write('note.txt', 'note\n')
  const { commit } = await checkout.commit()
  assert.equal(git(base.repo, 'diff', '--name-only', base.commit, commit), 'note.txt')
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'note.txt'), 'utf8'), 'note\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

test('a detached checkout uses its own rules even when the source branch enables CRLF', async t => {
  const config = await lineEndingClone(t, { global: '[core]\n  autocrlf = false\n' })
  const base = await projectBase(config)
  await branchRules(base.repo, base.branch, true)
  const checkout = await worktree.openAdoptedCheckout(config, base, 'detached', base.commit)
  await checkout.verifyUnchanged()
  assert.equal(await readFile(join(checkout.path, 'index.mjs'), 'utf8'), defaultFiles['index.mjs'])
})

test('removing a clean Ticket worktree honors branch-specific CRLF conversion', async t => {
  const config = await lineEndingClone(t, { global: '[core]\n  autocrlf = false\n' })
  const base = await projectBase(config)
  await branchRules(base.repo, 'engineering/**', true)
  const path = join(config.worktrees, 'crlf')
  git(base.repo, 'worktree', 'add', '-q', '-b', 'engineering/crlf', path, base.commit)
  assert.equal(await readFile(join(path, 'index.mjs'), 'utf8'), 'export const value = 1\r\n')
  await worktree.removeTicketCheckout(config, base, 'crlf', base.commit)
  await assert.rejects(realpath(path), { code: 'ENOENT' })
})

test('an invalid branch-specific rule does not leave an empty worktree or remove existing files', async t => {
  const config = await lineEndingClone(t)
  const base = await projectBase(config)
  const before = git(base.repo, 'worktree', 'list', '--porcelain')
  const existing = join(config.worktrees, 'existing')
  await mkdir(existing, { recursive: true })
  await writeFile(join(existing, 'note.txt'), 'mine\n')
  await branchRules(base.repo, 'engineering/**', 'invalid')
  await assert.rejects(openCheckout(config, base, 'existing'), /already exists/)
  assert.equal(await readFile(join(existing, 'note.txt'), 'utf8'), 'mine\n')
  await assert.rejects(openCheckout(config, base, 'invalid'), /autocrlf/i)
  assert.equal(git(base.repo, 'worktree', 'list', '--porcelain'), before)
  await assert.rejects(realpath(join(config.worktrees, 'invalid')), { code: 'ENOENT' })
})

test('the user text policy overrides system defaults and refuses irreversible conversions', async t => {
  const config = await lineEndingClone(t, {
    system: '[core]\n  autocrlf = input\n',
    global: '[core]\n  autocrlf = false\n  eol = crlf\n  safecrlf = true\n',
    files: { '.gitattributes': '*.txt text\n', 'guide.txt': 'one\ntwo\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'mixed')
  assert.equal(await checkout.read('guide.txt'), 'one\r\ntwo\r\n')
  await checkout.write('guide.txt', 'one\r\nthree\n')
  await assert.rejects(checkout.commit(), /LF would be replaced by CRLF/)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), base.commit)
})

test('reading line endings does not install a global Git filter in task worktrees', async t => {
  const config = await lineEndingClone(t, {
    global: '[core]\n  autocrlf = true\n[filter "external"]\n  required = true\n  clean = false\n  smudge = false\n',
    files: { '.gitattributes': '*.txt filter=external\n', 'index.mjs': 'initial\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'isolated')
  await checkout.write('new.txt', 'one\r\ntwo\r\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'new.txt'), 'utf8'), 'one\r\ntwo\r\n')
})

for (const [source, path, setting] of [
  ['core.attributesFile', 'my rules', '  attributesFile = ~/my rules\n'],
  ['XDG', 'settings/git/attributes', ''],
]) {
  test(`user attributes from ${source} protect raw files and defer to project rules`, async t => {
    const config = await lineEndingClone(t, {
      global: '[core]\n  autocrlf = true\n' + setting,
      attributes: { path, content: 'raw.txt -text\n"two words.txt" text eol=lf\nkeep.txt text eol=lf\n' },
      files: { 'raw.txt': 'old\n', 'keep.txt': 'keep\n', 'two words.txt': 'words\n', '.gitattributes': 'keep.txt text eol=crlf\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'user-rules')
    assert.equal(await checkout.read('raw.txt'), 'old\n')
    assert.equal(await checkout.read('two words.txt'), 'words\n')
    assert.equal(await checkout.read('keep.txt'), 'keep\r\n')
    await checkout.write('raw.txt', 'new\n')
    const { commit } = await checkout.commit()
    const target = join(base.repo, 'raw.txt')
    await writeFile(target, 'old\r\n')
    await assert.rejects(mergeDelivered(base.repo, { base, branch: checkout.branch, commit }), /clean working tree/)
    assert.equal(await readFile(target, 'utf8'), 'old\r\n')
    await writeFile(target, 'old\n')
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    assert.equal(await readFile(target, 'utf8'), 'new\n')
    assert.equal(git(base.repo, 'status', '--porcelain'), '')
  })
}

function requireExternalFilter(repo) {
  git(repo, 'config', 'filter.external.required', 'true')
  git(repo, 'config', 'filter.external.clean', 'false')
  git(repo, 'config', 'filter.external.smudge', 'false')
}

test('user attributes cannot activate a filter command or expand identifiers alongside EOL rules', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '*.txt text eol=lf filter=external ident\n' },
  })
  const base = await projectBase(config)
  requireExternalFilter(base.repo)
  const checkout = await openCheckout(config, base, 'only-eol')
  await checkout.write('note.txt', '$Id$\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'note.txt'), 'utf8'), '$Id$\n')
})

test('a user attribute leaves project identifier expansion active on other paths', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '*.txt -text ident\n' },
    files: { '.gitattributes': '*.md ident\n', 'raw.txt': '$Id$\n', 'doc.md': '$Id$\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'project-ident')
  assert.equal(await checkout.read('raw.txt'), '$Id$\n')
  assert.equal(await checkout.read('doc.md'), await readFile(join(base.repo, 'doc.md'), 'utf8'))
  assert.match(await checkout.read('doc.md'), /^\$Id: [a-f0-9]+ \$/m)
})

test('user attribute macros preserve raw bytes without activating other attributes', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]exact -text ident\n*.dat exact\n*.bin binary\n' },
    files: { 'raw.dat': '$Id$\n', 'raw.bin': 'data\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'raw')
  assert.equal(await checkout.read('raw.dat'), '$Id$\n')
  assert.equal(await checkout.read('raw.bin'), 'data\n')
})

async function mergeRawText(base, checkout, eol = '\n') {
  await checkout.write('raw.txt', 'new\n')
  const { commit } = await checkout.commit()
  assert.equal(git(base.repo, 'diff', '--name-only', base.commit, commit), 'raw.txt')
  const target = join(base.repo, 'raw.txt')
  await ageFile(target)
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(target, 'utf8'), 'new' + eol)
}

test('user attributes can refer to a project macro and the project can unset binary', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: 'raw.txt exact\nother.txt binary\n' },
    files: { '.gitattributes': '[attr]exact -text\nother.txt !binary\n', 'raw.txt': 'old\n', 'other.txt': 'other\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'macro')
  assert.equal(await checkout.read('raw.txt'), 'old\n')
  assert.equal(await checkout.read('other.txt'), 'other\r\n')
  await mergeRawText(base, checkout)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

test('user attributes invoking a redefined macro cannot start a repository filter', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]exact -text\n*.txt exact\n' },
    files: { '.gitattributes': '[attr]exact -text filter=external\n' },
  })
  const base = await projectBase(config)
  requireExternalFilter(base.repo)
  const checkout = await openCheckout(config, base, 'redefined')
  await checkout.write('note.txt', 'user input\n')
  const { commit } = await checkout.commit()
  assert.equal(git(base.repo, 'show', commit + ':note.txt'), 'user input')
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'note.txt'), 'utf8'), 'user input\n')
})

test('a user attribute macro named ident preserves line endings without expanding identifiers', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]ident -text\n*.dat ident\n' },
    files: { 'original.dat': '$Id$\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'reserved')
  assert.equal(await checkout.read('original.dat'), '$Id$\n')
})

test('user attribute macros referenced from the project cannot activate nested filters', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]exact internal\n' },
    files: { '.gitattributes': '[attr]internal -text filter=external\n* text=auto\n*.txt exact\n', 'raw.txt': 'original\n' },
  })
  const base = await projectBase(config)
  requireExternalFilter(base.repo)
  const checkout = await openCheckout(config, base, 'nested')
  assert.equal(await checkout.read('raw.txt'), 'original\n')
  await mergeRawText(base, checkout)
})

async function checkTextRoundTrip(config, eol = '\n') {
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'override')
  assert.equal(await checkout.read('raw.txt'), 'old' + eol)
  await mergeRawText(base, checkout, eol)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
}

for (const [macro, defaults, eol] of [
  ['!text eol=crlf', '-text', '\r\n'],
  ['text !eol', 'text=auto eol=crlf', '\n'],
]) {
  test('a user attribute macro keeps the reset in ' + macro, async t => {
    const config = await lineEndingClone(t, {
      // Resetting eol falls back to core.eol, which defaults to CRLF on Windows.
      global: '[core]\n  autocrlf = false\n  eol = lf\n',
      attributes: { content: '[attr]platform ' + macro + '\n' },
      files: { '.gitattributes': '* ' + defaults + '\n*.txt platform\n', 'raw.txt': 'old\n' },
    })
    assert.equal(await readFile(join(config.repo, 'raw.txt'), 'utf8'), 'old' + eol)
    await checkTextRoundTrip(config, eol)
  })
}

for (const [inner, defaults, eol] of [['text', '-text', '\n'], ['-text', 'text=auto', '\r\n']]) {
  test('a user attribute macro honors per-file cancellation of nested ' + inner, async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: '[attr]platform inner\n' },
      files: {
        '.gitattributes': '[attr]inner ' + inner + '\n* ' + defaults + '\n*.txt platform\nraw.txt !inner\n',
        'other.txt': 'other\n', 'raw.txt': 'old\n',
      },
    })
    assert.equal(await readFile(join(config.repo, 'raw.txt'), 'utf8'), 'old' + eol)
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'cancel-nested')
    assert.equal(await checkout.read('other.txt'), inner === 'text' ? 'other\r\n' : 'other\n')
    assert.equal(await checkout.read('raw.txt'), 'old' + eol)
    await mergeRawText(base, checkout, eol)
    await assertSettledCheckout(base.repo, join(base.repo, 'raw.txt'))
  })
}

test('a user attribute macro cannot enable a parallel target filter when a candidate adds unrelated attributes', async t => {
  const initial = '* text=auto\n*.txt platform\nexisting.txt filter=project\n'
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]platform text !filter\n' },
    files: { '.gitattributes': initial, 'existing.txt': 'old\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'parallel-filter')
  await checkout.write('sub/.gitattributes', '*.foo -text\n')
  await checkout.write('new.txt', 'new\n')
  const { commit } = await checkout.commit()
  await writeFile(join(base.repo, '.gitattributes'), '[attr]text filter=external\n' + initial)
  commitTracked(base.repo, 'Add an independent filter macro')
  git(base.repo, 'config', 'filter.external.smudge', 'echo smudge-%f >> .git/calls && cat')
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  await assert.rejects(readFile(join(base.repo, '.git', 'calls')), { code: 'ENOENT' })
  assert.equal(await readFile(join(base.repo, 'new.txt'), 'utf8'), 'new\r\n')
  await assertSettledCheckout(base.repo, join(base.repo, 'new.txt'))
})

test('a user attribute macro respects cancellation of a nested ident macro for one path', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]ident text\n[attr]outer ident\n' },
    files: { '.gitattributes': '* -text\n*.txt outer\nraw.txt !ident\n', 'raw.txt': 'old\n', 'other.txt': 'other\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'cancel-ident')
  assert.equal(await checkout.read('other.txt'), 'other\r\n')
  assert.equal(await checkout.read('raw.txt'), 'old\n')
  await mergeRawText(base, checkout)
  await assertSettledCheckout(base.repo, join(base.repo, 'raw.txt'))
})

for (const [change, user, existing, added, expected, split] of [
  ['uses a new text rule', '-text', '', '*.txt platform\n', 'new\n'],
  ['introduces a nested filter', 'text !filter', 'existing.txt platform filter=project\n',
    '[attr]text filter=external\nnew.txt platform\n', 'new\r\n'],
  ['defines the filter macro', 'text !filter', 'existing.txt platform filter=project\n',
    '[attr]text filter=external\n', 'new\r\n', true],
]) {
  test('a user attribute applies to new files when only the target ' + change, async t => {
    const initial = '* text=auto\n' + existing
    const config = await lineEndingClone(t, {
      attributes: { content: '[attr]platform ' + user + '\n' },
      files: { '.gitattributes': initial, 'existing.txt': 'old\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'new-caller')
    await checkout.write('sub/.gitattributes', split ? 'new.txt platform\n' : '*.foo -text\n')
    const candidatePath = split ? 'sub/new.txt' : 'new.txt'
    await checkout.write(candidatePath, 'new\n')
    const { commit } = await checkout.commit()
    await writeFile(join(base.repo, '.gitattributes'), initial + added)
    commitTracked(base.repo, 'Add a rule on the target')
    git(base.repo, 'config', 'filter.external.smudge', 'echo smudge-%f >> .git/calls && cat')
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    await assert.rejects(readFile(join(base.repo, '.git', 'calls')), { code: 'ENOENT' })
    assert.equal(await readFile(join(base.repo, candidatePath), 'utf8'), expected)
    await assertSettledCheckout(base.repo, join(base.repo, candidatePath))
  })
}

test('a user attribute macro can combine a project macro with its own line ending', async t => {
  const config = await lineEndingClone(t, {
    global: '[core]\n  autocrlf = false\n',
    attributes: { content: '[attr]platform inner eol=crlf\n' },
    files: { '.gitattributes': '[attr]inner -text\n*.txt !text\n*.txt platform\n', 'raw.txt': 'old\n' },
  })
  assert.equal(await readFile(join(config.repo, 'raw.txt'), 'utf8'), 'old\n')
  await checkTextRoundTrip(config)
})

test('a shared user attribute macro cannot invoke a filter on a path with no text default', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '[attr]platform text !filter\n' },
    files: {
      '.gitattributes': '[attr]text filter=external\nfoo.txt text=auto\n*.txt platform\nfoo.txt !filter\n',
      'foo.txt': 'first\n', 'bar.txt': 'other\n',
    },
  })
  const base = await projectBase(config)
  requireExternalFilter(base.repo)
  const checkout = await openCheckout(config, base, 'shared')
  assert.equal(await checkout.read('bar.txt'), 'other\r\n')
  await checkout.write('bar.txt', 'changed\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'bar.txt'), 'utf8'), 'changed\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

for (const [name, rules, projectRules, eol] of [
  ['existing project macro beside a user macro', '[attr]platform eol=crlf\n',
    '[attr]ident -text\n* text=auto\n*.txt ident\n*.txt platform\n', '\n'],
  ['existing project macro beside a nested user macro', '[attr]outer inner\n[attr]inner eol=crlf\n',
    '[attr]ident -text\n* text=auto\n*.txt ident\n*.txt outer\n', '\n'],
  ['nested user override of a project default', '[attr]outer inner\n[attr]inner -text\n',
    '* text=auto\n*.txt outer\n', '\n'],
  ['unrelated user attribute on another path', '[attr]platform eol=crlf\n.gitattributes ident\n',
    '[attr]ident -text\n* text=auto\n*.txt ident\n*.txt platform\n', '\n'],
  ['nested user macro unset by the project', '[attr]outer inner\n[attr]inner -text\n',
    '*.txt outer\n*.txt !inner\n', '\r\n'],
  ['nested project macro unset by the project', '[attr]outer inner\n',
    '[attr]inner -text\n*.txt outer\n*.txt !inner\n', '\r\n'],
  ['quoted user definition', '"[attr]exact" -text\n*.txt exact\n', '', '\n'],
  ['escaped user definition', '"\\133attr\\135exact" -text\n*.txt exact\n', '', '\n'],
  ['cancelled nested ident', '[attr]ident -text\n[attr]outer ident\n', '*.txt outer\n*.txt !ident\n', '\r\n'],
  ['active nested ident', '[attr]ident -text\n[attr]outer ident\n', '*.txt outer\n', '\n'],
  ['active ident above text default', '[attr]ident -text\n[attr]outer ident\n', '* text=auto\n*.txt outer\n', '\n'],
  ['cancelled ident above text default', '[attr]ident -text\n[attr]outer ident\n', '* text=auto\n*.txt outer\n*.txt !ident\n', '\r\n'],
  ['project override of a text default', '[attr]raw -text\n', '* text=auto\n*.txt raw\n', '\n'],
  ['user definition of binary', '[attr]binary text eol=crlf\n', '*.txt binary\n', '\r\n'],
  ['nested project ident macro', '*.txt exact\n', '[attr]ident -text\n[attr]exact ident\n', '\n'],
  ['project ident macro', '*.txt ident\n', '[attr]ident -text\n', '\n'],
  ['valued binary override', '*.txt binary\n*.txt binary=disabled\n', '', '\r\n'],
]) {
  test('user attributes respect the ' + name + ' on checkout and merge', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: rules },
      files: { '.gitattributes': projectRules, 'raw.txt': 'old\n' },
    })
    await checkTextRoundTrip(config, eol)
  })
}

for (const [name, extra, project] of [
  ['path rule', 'other.txt ident\n', ''],
  ['second macro', '[attr]extra ident\n', 'other.txt extra\n'],
]) {
  test('a shared user attribute macro cannot transfer a ' + name + ' between files', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: '[attr]platform eol=crlf\n' + extra },
      files: {
        '.gitattributes': '[attr]ident -text\n* text=auto\nraw.txt ident\n*.txt platform\n' + project,
        'raw.txt': 'old\n', 'other.txt': 'other\n',
      },
    })
    await checkTextRoundTrip(config)
  })
}

function commitTracked(repo, subject) {
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', subject)
}

for (const [name, userRules, before, after, expected, withFilter] of [
  ['removes an override', '*.txt -text\n', '*.txt text eol=crlf\n', '# use the global defaults\n', 'candidate\n', false],
  ['starts using a user macro', '[attr]platform eol=crlf filter=external\n', '# original\n', '*.txt platform\n', 'candidate\r\n', true],
]) {
  test('user attributes remain isolated when the target ' + name + ' after delivery', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: userRules },
      files: { '.gitattributes': before, 'seed.md': 'original\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'concurrent')
    await checkout.write('new.txt', 'candidate\n')
    const { commit } = await checkout.commit()
    await writeFile(join(base.repo, '.gitattributes'), after)
    commitTracked(base.repo, 'Update text rules')
    if (withFilter) requireExternalFilter(base.repo)
    const tip = git(base.repo, 'rev-parse', 'HEAD')
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    assert.equal(git(base.repo, 'show', '-s', '--format=%P', 'HEAD'), tip + ' ' + commit)
    assert.equal(await readFile(join(base.repo, 'new.txt'), 'utf8'), expected)
    // Normal Git would intentionally run the fixture's failing user filter.
    if (!withFilter) assert.equal(git(base.repo, 'status', '--porcelain'), '')
  })
}

for (const [prefix, setting] of [['', 'text'], ['* text=auto\n', 'text'], ['* text=auto\n', 'text !filter']]) {
  test('a user attribute enabling text cannot invoke a project filter through text' + (prefix ? ' over a project default using ' + setting : ''), async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: '[attr]platform ' + setting + '\n' },
      files: { '.gitattributes': prefix + '[attr]text filter=external\n*.txt platform\n', 'raw.txt': 'original\n' },
    })
    const base = await projectBase(config)
    requireExternalFilter(base.repo)
    const checkout = await openCheckout(config, base, 'filtered')
    assert.equal(await checkout.read('raw.txt'), 'original\r\n')
  })
}

test('a project can unset a user attribute macro with a built-in name', async t => {
  const config = await lineEndingClone(t, {
    global: '[core]\n  autocrlf = false\n',
    attributes: { content: '[attr]ident text eol=crlf\n*.txt ident\n' },
    files: { '.gitattributes': '*.txt !ident\n', 'raw.txt': 'old\n' },
  })
  await checkTextRoundTrip(config)
})

test('a user attribute for binary line endings leaves project merge drivers alone', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '*.txt binary\n' },
    files: { 'raw.txt': 'a\nb\nc\nd\ne\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'parallel-text')
  await checkout.write('raw.txt', 'first\nb\nc\nd\ne\n')
  const { commit } = await checkout.commit()
  await writeFile(join(base.repo, 'raw.txt'), 'a\nb\nc\nd\nlast\n')
  commitTracked(base.repo, 'Change another line')
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'raw.txt'), 'utf8'), 'first\nb\nc\nd\nlast\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

for (const [macro, initial, user] of [
  ['text', '# default\n', '*.new text\n'],
  ['exact', '[attr]exact -text\n', '*.new exact\n'],
  ['inner', '[attr]inner -text\n*.new platform\n', '[attr]platform inner\n'],
]) {
  test('user attributes cannot run a filter added to ' + macro + ' by the candidate', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: user },
      files: { '.gitattributes': initial, 'seed.md': 'original\n' },
    })
    const base = await projectBase(config)
    requireExternalFilter(base.repo)
    const checkout = await openCheckout(config, base, 'changed-macro')
    await checkout.write('.gitattributes', '[attr]' + macro + ' -text filter=external\n*.new platform\n')
    await checkout.write('foo.new', 'candidate\n')
    const { commit } = await checkout.commit()
    // The clone uses the user's text policy without the local failure sentinel.
    const reference = join(config.worktrees, 'reference')
    git(base.repo, 'clone', '-q', '--no-local', '-b', checkout.branch, base.repo, reference)
    const expected = await readFile(join(reference, 'foo.new'))
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    assert.deepEqual(await readFile(join(base.repo, 'foo.new')), expected)
  })
}

test('an unrelated attribute change keeps the project text override over a raw user default', async t => {
  const rules = '*.txt text=auto\n'
  const config = await lineEndingClone(t, {
    attributes: { content: '*.txt -text\n' },
    files: { '.gitattributes': rules, 'file.txt': 'old\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'keep-override')
  await checkout.write('.gitattributes', rules + '*.md text eol=lf\n')
  await checkout.write('file.txt', 'new\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'file.txt'), 'utf8'), 'new\r\n')
})

for (const [side, rule, explicitEol] of [
  ['candidate', '-text'],
  ['candidate', '-crlf'],
  ['candidate', '-text', 'project'],
  ['candidate', '-text', 'user'],
  ['candidate', '-text', 'retained'],
  ['candidate', '-crlf', 'retained'],
  ['target', '-text'],
]) {
  const label = rule + (explicitEol ? ' and ' + explicitEol + ' eol' : '')
  test('a user attribute collision follows a changed ' + side + ' rule in a divergent merge with ' + label, async t => {
    const retained = explicitEol === 'retained'
    const cancelled = '*.txt !ident' + (explicitEol === 'project' || retained ? ' eol=crlf' : '') + '\n'
    const initial = side === 'candidate' ? cancelled : '# use default\n'
    const expected = side === 'candidate' ? '\n' : '\r\n'
    const config = await lineEndingClone(t, {
      attributes: { content: '[attr]ident ' + rule + '\n*.txt ident' + (explicitEol === 'user' ? ' eol=crlf' : '') + '\n' },
      files: { '.gitattributes': initial, 'seed.md': 'base\n', 'raw.txt': 'old\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'change-macro')
    if (side === 'candidate') {
      const project = retained ? '*.txt eol=crlf\n' : ''
      await checkout.write('.gitattributes', project + 'mixed.txt whitespace=cr-at-eol\n')
    }
    await checkout.write('raw.txt', 'edited\n')
    await checkout.write('new.txt', 'new\n')
    if (side === 'candidate') await checkout.write('mixed.txt', 'one\r\ntwo\n')
    if (retained) await checkout.write('literal.txt', '$Id$\n')
    const { commit } = await checkout.commit()
    if (side === 'target') await writeFile(join(base.repo, '.gitattributes'), cancelled)
    await writeFile(join(base.repo, 'seed.md'), 'parallel\n')
    commitTracked(base.repo, 'Parallel change')
    // Force Git to recheck the bytes even on filesystems with sub-second mtimes.
    const later = new Date(Date.now() + 60_000)
    await utimes(join(base.repo, 'raw.txt'), later, later)
    assert.equal(git(base.repo, 'status', '--porcelain'), '')
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    if (side === 'candidate') assert.equal(await readFile(join(base.repo, 'mixed.txt'), 'utf8'), 'one\r\ntwo\n')
    if (retained) assert.equal(await readFile(join(base.repo, 'literal.txt'), 'utf8'), '$Id$\n')
    await ageFile(join(base.repo, 'new.txt'))
    assert.equal(await readFile(join(base.repo, 'new.txt'), 'utf8'), 'new' + expected)
    await ageFile(join(base.repo, 'raw.txt'))
    assert.equal(await readFile(join(base.repo, 'raw.txt'), 'utf8'), 'edited' + expected)
    assert.equal(git(base.repo, 'status', '--porcelain'), '')
  })
}

for (const pattern of ['"[attr]text"', '"\\133attr\\135text"']) {
  test('a quoted user attribute reference cannot start a project filter through ' + pattern, async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: '*.txt text\n' },
      files: { '.gitattributes': pattern + ' filter=external\n', 'raw.txt': 'original\n' },
    })
    const base = await projectBase(config)
    requireExternalFilter(base.repo)
    const checkout = await openCheckout(config, base, 'quote')
    assert.equal(await checkout.read('raw.txt'), 'original\r\n')
    await mergeRawText(base, checkout, '\r\n')
  })
}

async function assertSettledCheckout(repo, path) {
  await ageFile(path)
  assert.equal(git(repo, 'status', '--porcelain'), '')
  await assert.rejects(realpath(join(repo, '.git', 'MERGE_HEAD')), { code: 'ENOENT' })
}

for (const rule of ['-merge', 'merge=union']) {
  test('a user attribute macro preserves an explicit project ' + rule + ' and ident', async t => {
    const config = await lineEndingClone(t, {
      global: '[core]\n  autocrlf = false\n',
      attributes: { content: '[attr]platform text eol=lf\n' },
      files: {
        '.gitattributes': '* text=auto\n*.txt ' + rule + ' ident\n*.txt platform\n',
        'raw.txt': 'one\ntwo\nthree\nfour\nfive\n',
        'id.txt': '$Id$\n',
      },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'driver')
    const id = await checkout.read('id.txt')
    await checkout.write('raw.txt', 'candidate\ntwo\nthree\nfour\nfive\n')
    const { commit } = await checkout.commit()
    const file = join(base.repo, 'raw.txt')
    const target = rule === '-merge' ? 'one\ntwo\nthree\nfour\ntarget\n' : 'target\ntwo\nthree\nfour\nfive\n'
    await writeFile(file, target)
    commitTracked(base.repo, 'Change the target file')
    const head = git(base.repo, 'rev-parse', 'HEAD')
    const merge = mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    if (rule === '-merge') {
      await assert.rejects(merge, /conflict/i)
      assert.equal(git(base.repo, 'rev-parse', 'HEAD'), head)
      assert.equal(await readFile(file, 'utf8'), target)
    } else {
      await merge
      assert.equal(git(base.repo, 'show', '-s', '--format=%P', 'HEAD'), head + ' ' + commit)
      assert.equal(await readFile(file, 'utf8'), 'target\ncandidate\ntwo\nthree\nfour\nfive\n')
    }
    assert.match(id, /^\$Id: [a-f0-9]+ \$/m)
    await assertSettledCheckout(base.repo, file)
  })
}

for (const [name, user, prefix, kept, change = 'raw.txt text eol=crlf\n'] of [
  ['a target override', 'note.md -text\n', '', 'raw.txt -text\r\n'],
  ['a user default', 'raw.txt -text\n', '', '# keep defaults\r\n'],
  ['a user default and reset', 'raw.txt -text\n', '', '# keep defaults\r\n', 'raw.txt !text\n'],
  ['a macro on another path', '[attr]myraw -text\n', 'note.md text=auto\nnote.md myraw\n', 'raw.txt -text\n'],
]) {
  test('user attributes follow the project resolution of a conflict with ' + name, async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: user },
      files: { '.gitattributes': prefix + '# default\n', 'note.md': 'keep\n' },
    })
    const base = await projectBase(config)
    const info = join(base.repo, '.git', 'info')
    await mkdir(info, { recursive: true })
    await writeFile(join(info, 'attributes'), '.gitattributes merge=keep\n')
    git(base.repo, 'config', 'merge.keep.driver', 'echo keep >> .git/driver-calls')
    const checkout = await openCheckout(config, base, 'attr-driver')
    await checkout.write('.gitattributes', prefix + change)
    await checkout.write('raw.txt', 'candidate\n')
    const { commit } = await checkout.commit()
    await writeFile(join(base.repo, '.gitattributes'), prefix + kept)
    commitTracked(base.repo, 'Keep raw files unchanged')
    await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    const raw = join(base.repo, 'raw.txt')
    assert.equal((await readFile(join(base.repo, '.git', 'driver-calls'), 'utf8')).trim(), 'keep')
    assert.equal(await readFile(raw, 'utf8'), 'candidate\n')
    await assertSettledCheckout(base.repo, raw)
  })
}

for (const [before, after, success] of [
  ['# default\n', 'clash.txt merge=union\n', false],
  ['clash.txt merge=union\n', '# default\n', true],
]) {
  test('a user attribute keeps the target merge rule when the candidate ' + (success ? 'removes' : 'adds') + ' union', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: 'note.md -text\n' },
      files: { '.gitattributes': before, 'note.md': 'keep\n', 'clash.txt': 'base\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'change-driver')
    await checkout.write('.gitattributes', after)
    await checkout.write('clash.txt', 'candidate\r\n')
    const { commit } = await checkout.commit()
    const path = join(base.repo, 'clash.txt')
    await writeFile(path, 'target\r\n')
    commitTracked(base.repo, 'Change the same line')
    const head = git(base.repo, 'rev-parse', 'HEAD')
    const merge = mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    if (success) {
      await merge
      assert.equal(git(base.repo, 'show', '-s', '--format=%P', 'HEAD'), head + ' ' + commit)
      assert.equal(await readFile(path, 'utf8'), 'target\r\ncandidate\r\n')
    } else {
      await assert.rejects(merge, /conflict/i)
      assert.equal(git(base.repo, 'rev-parse', 'HEAD'), head)
      assert.equal(await readFile(path, 'utf8'), 'target\r\n')
    }
    assert.equal(git(base.repo, 'status', '--porcelain'), '')
  })
}

for (const [policy, rule, driver, result] of [
  ['private union', 'merge=union', undefined, 'target\r\ncandidate\r\n'],
  ['custom resolution', 'merge=tracked', 'echo run >> .git/driver-calls', 'target\r\n'],
  ['private binary', '-merge', undefined, null],
  ['custom conflict', 'merge=tracked', 'echo run >> .git/driver-calls && exit 1', null],
]) {
  test('user attributes preserve a ' + policy + ' when a candidate changes text rules', async t => {
    const attributes = driver ? 'clash.txt ' + rule + '\n' : '# default\n'
    const config = await lineEndingClone(t, {
      attributes: { content: 'raw.txt -text\nspecial.md -text\n' },
      files: { '.gitattributes': attributes, 'special.md': 'unchanged\n', 'raw.txt': 'old\n', 'clash.txt': 'old\nb\nc\nd\ne\n' },
    })
    const base = await projectBase(config)
    if (driver) {
      git(base.repo, 'config', 'merge.tracked.driver', driver)
    } else {
      const info = join(base.repo, '.git', 'info')
      await mkdir(info, { recursive: true })
      await writeFile(join(info, 'attributes'), 'clash.txt ' + rule + '\n')
    }
    const checkout = await openCheckout(config, base, 'driver')
    await checkout.write('.gitattributes', attributes + 'raw.txt text eol=crlf\n')
    await checkout.write('raw.txt', 'candidate\r\n')
    await checkout.write('clash.txt', 'candidate\nb\nc\nd\ne\n')
    const { commit } = await checkout.commit()
    const clash = join(base.repo, 'clash.txt')
    const target = result ? 'target\r\nb\r\nc\r\nd\r\ne\r\n' : 'old\r\nb\r\nc\r\nd\r\ntarget\r\n'
    await writeFile(clash, target)
    await mkdir(join(base.repo, 'sub'))
    await writeFile(join(base.repo, 'sub', '.gitattributes'), '*.md text eol=lf\n')
    git(base.repo, 'add', 'sub/.gitattributes')
    commitTracked(base.repo, 'Make a concurrent change')
    const head = git(base.repo, 'rev-parse', 'HEAD')
    const raw = join(base.repo, 'raw.txt')
    const merge = mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
    if (result) {
      await merge
      assert.equal(git(base.repo, 'show', '-s', '--format=%P', 'HEAD'), head + ' ' + commit)
      assert.equal(await readFile(clash, 'utf8'), result + 'b\r\nc\r\nd\r\ne\r\n')
      assert.equal(await readFile(raw, 'utf8'), 'candidate\r\n')
    } else {
      await assert.rejects(merge, /conflict/i)
      assert.equal(git(base.repo, 'rev-parse', 'HEAD'), head)
      assert.equal(await readFile(raw, 'utf8'), 'old\n')
      assert.equal(await readFile(clash, 'utf8'), target)
    }
    if (driver) {
      const calls = await readFile(join(base.repo, '.git', 'driver-calls'), 'utf8')
      assert.equal(calls.trim(), 'run')
    }
    await assertSettledCheckout(base.repo, raw)
  })
}

test('user attributes do not run a local merge driver twice when text rules change', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '*.md -text\n' },
    files: { '.gitattributes': 'both.txt merge=tracked\n', 'keep.md': 'keep\n', 'both.txt': 'one\ntwo\nthree\nfour\nfive\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'driver')
  await checkout.write('.gitattributes', 'both.txt merge=tracked\n*.new text eol=lf\n')
  await checkout.write('both.txt', 'candidate\ntwo\nthree\nfour\nfive\n')
  const { commit } = await checkout.commit()
  await writeFile(join(base.repo, 'both.txt'), 'one\ntwo\nthree\nfour\ntarget\n')
  commitTracked(base.repo, 'Change last line')
  git(base.repo, 'config', 'merge.tracked.driver', 'echo run >> .git/driver-calls && git merge-file %A %O %B')
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal((await readFile(join(base.repo, '.git', 'driver-calls'), 'utf8')).trim().split(/\r?\n/).length, 1)
  assert.equal(await readFile(join(base.repo, 'both.txt'), 'utf8'), 'candidate\r\ntwo\r\nthree\r\nfour\r\ntarget\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

for (const [name, user, before, after, startEol, endEol] of [
  ['a macro over a default', '[attr]exact -text\n', '* text=auto\nraw.txt exact\n', '* text=auto\nraw.txt text eol=crlf\n', '\n', '\r\n'],
  ['old macro', '[attr]exact -text\n', 'raw.txt exact\n', 'raw.txt text eol=crlf\n', '\n', '\r\n'],
  ['removed raw override', '*.txt text eol=crlf\n', 'raw.txt -text\n', '# default\n', '\n', '\r\n'],
  ['removed CRLF override', 'raw.txt -text\n', 'raw.txt text eol=crlf\n', '# default\n', '\r\n', '\n'],
  ['old direct', 'raw.txt -text\n', '# default\n', 'raw.txt text eol=crlf\n', '\n', '\r\n'],
]) {
  test('a user attribute restores ' + name + ' across a conflict', async t => {
    const config = await lineEndingClone(t, {
      attributes: { content: user + 'keep.md -text\n' },
      files: { '.gitattributes': before, 'raw.txt': 'old\n', 'keep.md': 'keep\n', 'clash.txt': 'old\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'clash')
    await checkout.write('.gitattributes', after)
    await checkout.write('raw.txt', 'candidate' + endEol)
    await checkout.write('clash.txt', 'incoming\r\n')
    const { commit } = await checkout.commit()
    await writeFile(join(base.repo, 'clash.txt'), 'target\r\n')
    commitTracked(base.repo, 'Change the same line')
    const head = git(base.repo, 'rev-parse', 'HEAD')
    const original = join(base.repo, 'raw.txt')
    assert.equal(await readFile(original, 'utf8'), 'old' + startEol)
    await assert.rejects(mergeDelivered(base.repo, { base, branch: checkout.branch, commit }), /conflict/i)
    assert.equal(git(base.repo, 'rev-parse', 'HEAD'), head)
    assert.equal(await readFile(original, 'utf8'), 'old' + startEol)
    assert.equal(await readFile(join(base.repo, 'clash.txt'), 'utf8'), 'target\r\n')
    await assertSettledCheckout(base.repo, original)
  })
}

test('user attributes cannot activate a private info/attributes filter via text', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '*.txt text\n' },
    files: { 'raw.txt': '$Id$\n' },
  })
  const base = await projectBase(config)
  const file = join(base.repo, '.git', 'info', 'attributes')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, '[attr]text filter=external ident\n')
  requireExternalFilter(base.repo)
  const checkout = await openCheckout(config, base, 'private')
  assert.equal(await checkout.read('raw.txt'), '$Id$\r\n')
  await checkout.write('raw.txt', '$Id$ edited\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'raw.txt'), 'utf8'), '$Id$ edited\r\n')
  assert.equal(await readFile(file, 'utf8'), '[attr]text filter=external ident\n')
})

test('user attributes distinguish a literal bracket in a new path from a wildcard', async t => {
  const config = await lineEndingClone(t, {
    attributes: { content: '"docs/a \\\\[1\\\\].txt" -text\n' },
  })
  const base = await projectBase(config)
  const checkout = await openCheckout(config, base, 'literal')
  await checkout.write('docs/a [1].txt', 'literal\n')
  await checkout.write('docs/a 1.txt', 'ordinary\n')
  const { commit } = await checkout.commit()
  await mergeDelivered(base.repo, { base, branch: checkout.branch, commit })
  assert.equal(await readFile(join(base.repo, 'docs/a [1].txt'), 'utf8'), 'literal\n')
  assert.equal(await readFile(join(base.repo, 'docs/a 1.txt'), 'utf8'), 'ordinary\r\n')
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

for (const [change, file, content, stage] of [
  ['an edit', 'value.txt', 'edited\r\n'],
  ['a staged change', 'value.txt', 'staged\r\n', true],
  ['an untracked file', 'new.txt', 'new\r\n'],
  ['a raw line-ending change', 'raw.txt', 'original\r\n'],
]) {
  test(`global CRLF conversion still blocks a merge with ${change}`, async t => {
    const config = await lineEndingClone(t, {
      files: { '.gitattributes': 'raw.txt -text\n', 'value.txt': 'original\n', 'raw.txt': 'original\n' },
    })
    const base = await projectBase(config)
    const checkout = await openCheckout(config, base, 'deliver')
    await checkout.write('other.txt', 'candidate\r\n')
    const { commit } = await checkout.commit()
    const target = join(base.repo, file)
    await writeFile(target, content)
    if (stage) git(base.repo, 'add', file)
    const status = git(base.repo, 'status', '--porcelain')
    assert.notEqual(status, '')
    await assert.rejects(mergeDelivered(base.repo, { base, branch: checkout.branch, commit }), /clean working tree/)
    assert.equal(git(base.repo, 'rev-parse', 'HEAD'), base.commit)
    assert.equal(git(base.repo, 'status', '--porcelain'), status)
    assert.equal(await readFile(target, 'utf8'), content)
  })
}

test('a ticket creates a new Git candidate for any regular files including new docs and deletes without an allowlist', async t => {
  const { config, base } = await project(t, { ...defaultFiles, '.gitattributes': '* text eol=lf\n' })
  const checkout = await openCheckout(config, base, 'demo-1')
  assert.equal(await checkout.read('index.mjs'), 'export const value = 1\n')
  assert.match(base.standards, /Use const for fixed values/)

  // Allow creating new docs, nested source files, and editing existing files without source+test coupling
  await checkout.write('docs/guide.md', '# Guide\n\nUpdated docs.\n')
  const docCandidate = await checkout.commit()
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD^'), base.commit)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), docCandidate.commit)
  assert.equal(git(checkout.path, 'status', '--porcelain'), '')
  assert.match(docCandidate.diff, /\+Updated docs\./)
  assert.equal(git(config.repo, 'rev-parse', 'HEAD'), base.commit)
  await checkout.verifyCandidate(docCandidate.commit)

  // Dirty worktree fails verifyCandidate
  await checkout.write('index.mjs', 'export const value = 3\n')
  await assert.rejects(checkout.verifyCandidate(docCandidate.commit), /clean candidate/)
})

test('a ticket accepts commits already made inside the worktree and rejects empty or rewritten history', async t => {
  const { config, base } = await project(t)
  const emptyCheckout = await openCheckout(config, base, 'demo-empty')
  await assert.rejects(emptyCheckout.commit(), /at least one.*change/i)

  const committedCheckout = await openCheckout(config, base, 'demo-self-commit')
  await writeFile(join(committedCheckout.path, 'README.md'), '# Project\n')
  git(committedCheckout.path, 'add', 'README.md')
  git(committedCheckout.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Add README')
  const result = await committedCheckout.commit()
  assert.equal(result.commit, git(committedCheckout.path, 'rev-parse', 'HEAD'))
  assert.match(result.diff, /\+# Project/)
  await committedCheckout.verifyCandidate(result.commit)

  // Rewriting away from base is rejected
  const rewritten = await openCheckout(config, base, 'demo-rewrite')
  git(rewritten.path, 'checkout', '--orphan', 'engineering/orphan')
  await writeFile(join(rewritten.path, 'orphan.txt'), 'x\n')
  git(rewritten.path, 'add', 'orphan.txt')
  git(rewritten.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Orphan')
  await assert.rejects(rewritten.commit(), /pinned base/)
})

test('a ticket refuses symlinks, .git edits, path traversal, and symlinked commits', async t => {
  const { config, base, home } = await project(t)
  const checkout = await openCheckout(config, base, 'demo-sec')
  const outside = join(home, 'outside.mjs')
  await writeFile(outside, 'outside')

  await assert.rejects(checkout.write('../escape.txt', 'x'), /safe relative/)
  await assert.rejects(checkout.write('.git/config', 'x'), /safe relative/)

  await rm(join(checkout.path, 'index.mjs'))
  await symlink(outside, join(checkout.path, 'index.mjs'))
  await assert.rejects(checkout.read('index.mjs'), /regular file/)
  await assert.rejects(checkout.write('index.mjs', 'modified'), /regular file/)
  assert.equal(await readFile(outside, 'utf8'), 'outside')

  // Untracked symlink inside worktree fails commit
  await checkout.write('normal.mjs', 'export const value = 2\n')
  await symlink(outside, join(checkout.path, 'sneaky-link.txt'))
  await assert.rejects(checkout.commit(), /regular file/)

  // Even if committed directly in worktree via git, symlink blobs are rejected
  git(checkout.path, 'add', 'sneaky-link.txt')
  git(checkout.path, '-c', 'user.name=Worker', '-c', 'user.email=worker@local.invalid', 'commit', '-qm', 'Commit symlink')
  await assert.rejects(checkout.commit(), /regular/)
})

// Git hides this file on Windows. Opening with the create flag would fail before the guard runs.
async function changeMarker(file) {
  const handle = await open(file, 'r+')
  try {
    const { size } = await handle.stat()
    await handle.write('\n', size)
    return size
  } finally { await handle.close() }
}

test('a retained worktree must keep its marker, branch, and registered path', async t => {
  const { config, base, home } = await project(t)
  const checkout = await openCheckout(config, base, 'retained-1')
  await checkout.write('docs/kept.md', '# Kept\n')
  const reopened = await worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: checkout.branch })
  assert.deepEqual(await reopened.changes(), ['docs/kept.md'])
  assert.equal(reopened.name, 'retained-1')

  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: 'engineering/other' }),
    /is on engineering\/retained-1/)
  const markerFile = join(checkout.path, '.git')
  const originalSize = await changeMarker(markerFile)
  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: checkout.path, branch: checkout.branch }),
    /marker/)
  await truncate(markerFile, originalSize)

  const moved = join(await realpath(home), 'moved-retained-1')
  await execFileSync('git', ['-C', config.repo, 'worktree', 'move', checkout.path, moved])
  await assert.rejects(worktree.openRetainedCheckout(config, base, { path: moved, branch: checkout.branch }),
    /outside the configured worktrees root/)
})

test('a manual candidate must belong to the project, descend from the base, and name a source', async t => {
  const { config, base } = await project(t)
  const target = git(config.repo, 'symbolic-ref', '--short', 'HEAD')
  git(config.repo, 'switch', '-qc', 'manual-finish')
  await writeFile(join(config.repo, 'manual.mjs'), 'export const manual = true\n')
  git(config.repo, 'add', 'manual.mjs')
  git(config.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Manual finish')
  const commit = git(config.repo, 'rev-parse', 'HEAD')

  await assert.rejects(worktree.manualCandidate(config.repo, base.commit, commit, { branch: 'missing-branch' }),
    /does not exist/)
  const byBranch = await worktree.manualCandidate(config.repo, base.commit, commit, { branch: 'manual-finish' })
  assert.equal(byBranch.commit, commit)
  assert.equal(byBranch.branchTip, commit)
  assert.deepEqual(byBranch.branches, ['manual-finish'])
  assert.match(byBranch.diff, /manual\.mjs/)
  const byWorktree = await worktree.manualCandidate(config.repo, base.commit, commit, { worktree: config.repo })
  assert.equal(byWorktree.worktree, await realpath(config.repo))

  const adopted = await worktree.openAdoptedCheckout(config, base, 'adopted-manual', commit)
  await adopted.verifyUnchanged()
  const file = join(adopted.path, 'manual.mjs')
  const original = await readFile(file)
  await writeFile(file, 'export const manual = false\n')
  await assert.rejects(adopted.verifyUnchanged(), /changed tracked files/)
  await writeFile(file, original)
  await adopted.verifyUnchanged()
  git(config.repo, 'switch', '-q', target)
})

test('a ticket refuses a changed Git worktree marker before staging', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'worktree-marker')
  const file = join(checkout.path, '.git')
  await checkout.write('docs/notes.md', '# Notes\n')
  await changeMarker(file)
  await assert.rejects(checkout.commit(), /Git worktree marker changed/)
  assert.equal(git(checkout.path, 'rev-parse', 'HEAD'), base.commit)
  assert.equal(git(checkout.path, 'diff', '--cached', '--name-only'), '')
})

test('standards discovery falls back across CODING_STANDARDS, CONTRIBUTING, AGENTS, CLAUDE, and allows empty', async t => {
  const withFallback = await project(t, {
    'index.mjs': 'export const a = 1\n',
    'AGENTS.md': 'Keep functions small.\n',
    'CLAUDE.md': 'Prefer explicit errors.\n',
  })
  assert.match(withFallback.base.standards, /AGENTS\.md/)
  assert.match(withFallback.base.standards, /Keep functions small/)
  assert.match(withFallback.base.standards, /CLAUDE\.md/)
  assert.deepEqual(withFallback.base.standardsFiles, ['AGENTS.md', 'CLAUDE.md'])

  const withoutStandards = await project(t, { 'index.mjs': 'export const a = 1\n' })
  assert.equal(withoutStandards.base.standards, '')
  assert.deepEqual(withoutStandards.base.standardsFiles, [])

  // Symlinked standards file in Git is still refused
  const symlinked = await project(t, { 'index.mjs': 'export const a = 1\n' })
  await symlink('index.mjs', join(symlinked.config.repo, 'CODING_STANDARDS.md'))
  git(symlinked.config.repo, 'add', 'CODING_STANDARDS.md')
  git(symlinked.config.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Symlink standards')
  await assert.rejects(projectBase(symlinked.config), /CODING_STANDARDS\.md must be a regular/)
})

test('an integration prepares and merges arbitrary regular file changes and rejects symlink entries', async t => {
  const { config, base, home } = await project(t)
  const branch = 'engineering/spec-demo'
  const checkout = await openCheckout(config, base, 'first')
  await checkout.write('docs/spec-note.md', '# Note\n')
  await checkout.write('index.mjs', 'export const value = 2\n')
  const candidate = (await checkout.commit()).commit

  await worktree.createIntegration(base.repo, branch, base.commit)
  const merged = await worktree.inspectIntegration(config, base, { tip: base.commit, candidate }, ({ commit }) => commit)
  assert.equal(git(base.repo, 'show', '-s', '--format=%P', merged), `${base.commit} ${candidate}`)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, merged), true)
  assert.equal(await worktree.integrationTip(base.repo, branch), merged)

  // Tip containing a symlink entry is rejected
  const badCheckout = await openCheckout(config, base, 'bad-link')
  await symlink(join(home, 'nonexistent'), join(badCheckout.path, 'bad-link.txt'))
  git(badCheckout.path, 'add', 'bad-link.txt')
  git(badCheckout.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Add symlink')
  const badTip = git(badCheckout.path, 'rev-parse', 'HEAD')
  await assert.rejects(worktree.inspectIntegration(config, base, { tip: badTip }, () => badTip), /regular/)
})

test('a local tag sharing a branch name does not change approval or worktree provenance', async t => {
  const { config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'same-tag')
  await checkout.write('index.mjs', 'export const value = 4\n')
  const { commit } = await checkout.commit()
  git(base.repo, 'tag', base.branch, base.commit)
  git(base.repo, 'tag', checkout.branch, commit)
  assert.equal((await projectBase(config)).branch, base.branch)
  const source = await worktree.manualCandidate(base.repo, base.commit, commit, { worktree: checkout.path })
  assert.equal(source.worktreeBranch, checkout.branch)
  assert.deepEqual(source.branches, [checkout.branch])
  const result = await mergeDelivered(base.repo, { branch: checkout.branch, commit, base })
  assert.equal(result.merged, commit)
})

test('an integration conflict leaves the original branch and worktrees intact', async t => {
  const { config, base } = await project(t)
  const branch = 'engineering/spec-conflict'
  const candidates = []
  for (const value of [2, 3]) {
    const checkout = await openCheckout(config, base, `change-${value}`)
    await checkout.write('index.mjs', `export const value = ${value}\n`)
    candidates.push((await checkout.commit()).commit)
  }
  await worktree.createIntegration(base.repo, branch, base.commit)
  const first = await worktree.inspectIntegration(config, base, { tip: base.commit, candidate: candidates[0] }, ({ commit }) => commit)
  assert.equal(await worktree.advanceIntegration(base.repo, branch, base.commit, first), true)
  await assert.rejects(worktree.inspectIntegration(config, base, { tip: first, candidate: candidates[1] }, assert.fail), /CONFLICT/)
  assert.equal(await worktree.integrationTip(base.repo, branch), first)
  assert.equal(git(base.repo, 'status', '--porcelain'), '')
})

test('an empty nested Git root cannot create worktrees in the parent repository', async t => {
  const { home, config, base } = await project(t)
  const nested = join(base.repo, 'nested')
  git(base.repo, 'clone', '-q', '--no-local', base.repo, nested)
  const inner = { ...config, repo: nested }
  const approved = await projectBase(inner)
  await rename(nested, join(home, 'moved'))
  await mkdir(nested)
  const prior = git(base.repo, 'worktree', 'list', '--porcelain')
  await assert.rejects(openCheckout(inner, approved, 'unavailable'), /project changed/i)
  assert.equal(git(base.repo, 'worktree', 'list', '--porcelain'), prior)
})

test('ongoing integration and merge approval do not follow a redirected Git root into an identical clone', async t => {
  const { home, config, base } = await project(t)
  const checkout = await openCheckout(config, base, 'approved')
  await checkout.write('index.mjs', 'export const value = 42\n')
  const { commit } = await checkout.commit()
  const clone = join(home, 'copy')
  git(base.repo, 'clone', '--quiet', '--no-local', base.repo, clone)
  git(clone, 'branch', checkout.branch, commit)
  const original = join(home, 'original')
  await rename(base.repo, original)
  await symlink(clone, base.repo, 'junction')

  const integration = 'engineering/spec-in-progress'
  git(clone, 'branch', integration, base.commit)
  const refs = git(clone, 'show-ref')
  await assert.rejects(worktree.createIntegration(base.repo, 'engineering/spec-new', base.commit), /project changed/i)
  await assert.rejects(worktree.advanceIntegration(base.repo, integration, base.commit, commit), /project changed/i)
  await assert.rejects(worktree.integrationTip(base.repo, integration), /project changed/i)
  await assert.rejects(worktree.branchTip(base.repo, checkout.branch), /project changed/i)
  await assert.rejects(projectBase({ ...config, repo: base.repo }, undefined, base.commit), /project changed/i)
  assert.equal(git(clone, 'show-ref'), refs)
  for (const branch of [undefined, checkout.branch]) {
    await assert.rejects(mergeDelivered(base.repo, { branch, base, commit }), /project changed/i)
    assert.equal(git(clone, 'rev-parse', 'HEAD'), base.commit)
    assert.equal(git(original, 'rev-parse', 'HEAD'), base.commit)
  }
})

test('mergeDelivered performs a --no-ff merge on clean matching target and aborts safely on dirty or conflicted trees', async t => {
  const { config, base } = await project(t, { ...defaultFiles, '.gitattributes': '* text eol=lf\n' })
  const targetBranch = git(config.repo, 'symbolic-ref', '--short', 'HEAD')
  const checkout = await openCheckout(config, base, 'deliver-1')
  await checkout.write('index.mjs', 'export const value = 42\n')
  await checkout.write('docs/release.md', 'Released 42\n')
  const { commit } = await checkout.commit()

  // Refuses dirty target working copy
  await writeFile(join(config.repo, 'untracked.txt'), 'dirty\n')
  await assert.rejects(mergeDelivered(config.repo, { branch: checkout.branch, commit, targetBranch }), /clean/)
  await rm(join(config.repo, 'untracked.txt'))

  // Performs non-fast-forward merge
  const merged = await mergeDelivered(config.repo, { branch: checkout.branch, commit, targetBranch })
  assert.equal(merged.branch, targetBranch)
  assert.equal(merged.merged, commit)
  assert.equal(git(config.repo, 'show', '-s', '--format=%P', merged.mergeCommit), `${base.commit} ${commit}`)
  assert.equal(await readFile(join(config.repo, 'docs/release.md'), 'utf8'), 'Released 42\n')

  // Conflict aborts cleanly without leaving MERGE_HEAD
  const second = await openCheckout(config, base, 'deliver-conflict')
  await second.write('index.mjs', 'export const value = 99\n')
  const conflictCommit = (await second.commit()).commit
  await assert.rejects(mergeDelivered(config.repo, { branch: second.branch, commit: conflictCommit, targetBranch }), /conflict/i)
  assert.equal(git(config.repo, 'status', '--porcelain'), '')
})
