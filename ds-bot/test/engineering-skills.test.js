import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as filesystem from '@deepseek-ai/dsh-skill-filesystem'
import { install } from '../src/host/engineering-skills.js'

test('an empty home discovers the shipped engineering Skills through the DSH registry', async t => {
  const home = await mkdtemp(join(tmpdir(), 'engineering-skills-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(filesystem, { dshHome: home, agentsHome: join(home, 'agents'), watch: false })
  await ctx.plugin(scope => install({ ctx: scope }))

  const options = { cwd: home }
  const catalog = await ctx.skills.list(options)
  const byName = new Map(catalog.map(skill => [skill.name, skill]))
  for (const name of ['ask-matt', 'grill-with-docs', 'wayfinder', 'to-spec', 'to-tickets', 'implement',
    'implement-spec', 'triage', 'improve-codebase-architecture', 'retro']) {
    assert.equal(byName.get(name)?.invocation.modelInvocable, true, `${name} must support model invocation`)
  }
  assert.equal(byName.get('setup-matt-pocock-skills')?.invocation.userInvocable, true)
  assert.equal(byName.get('verify-candidate')?.invocation.modelInvocable, true)
  assert.equal(catalog.filter(skill => skill.provider === 'engineering-harness').length, 28)
  const interview = await ctx.skills.get('grilling', options)
  assert.match(interview.content, /one unresolved choice.*recommendation.*trade-off/i)
  assert.match(interview.content, /end.*question.*yes/i)
  assert.match(interview.content, /option labels.*outcomes.*technical comparison/i)
  assert.match(interview.content, /explicit.*interview.*rounds/i)
  const entry = catalog.find(skill => skill.name === 'prototype')
  assert.ok(entry?.invocation.modelInvocable)
  assert.equal(entry.content, undefined)
  const skill = await ctx.skills.get('prototype', options)
  assert.match(skill.content, /\[LOGIC\.md\]\(LOGIC\.md\)/)
  assert.ok((await stat(join(skill.resourceBase.path, 'LOGIC.md'))).isFile())
  assert.match(await readFile(join(import.meta.dirname, '../src/host/skills/matt/LICENSE'), 'utf8'), /MIT License\n\nCopyright \(c\) 2026 Matt Pocock/)

  ctx.skills.register({ name: 'project-method', description: 'A newly added project method.', source: 'runtime', content: 'Project instructions.' })
  assert.equal((await ctx.skills.list(options)).find(skill => skill.name === 'project-method')?.description, 'A newly added project method.')
  assert.equal((await ctx.skills.get('project-method', options))?.content, 'Project instructions.')
})
