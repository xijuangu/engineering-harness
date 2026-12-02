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
  assert.equal(catalog.filter(skill => skill.provider === 'engineering-harness').length, 27)
  const entry = catalog.find(skill => skill.name === 'prototype')
  assert.ok(entry?.invocation.modelInvocable)
  assert.equal(entry.content, undefined)
  const skill = await ctx.skills.get('prototype', options)
  assert.match(skill.content, /\[LOGIC\.md\]\(LOGIC\.md\)/)
  assert.ok((await stat(join(skill.resourceBase.path, 'LOGIC.md'))).isFile())
  assert.match(await readFile(join(import.meta.dirname, '../src/host/skills/matt/LICENSE'), 'utf8'), /MIT License\n\nCopyright \(c\) 2026 Matt Pocock/)
})
