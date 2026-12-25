import { existsSync } from 'node:fs'
import { join, sep } from 'node:path'
import * as filesystem from '@deepseek-ai/dsh-skill-filesystem'

export function install({ ctx }) {
  const bundled = join(import.meta.dirname, 'skills')
  // Shell tools following a Skill's reference files cannot read Electron archives.
  const unpacked = bundled.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
  const root = existsSync(unpacked) ? unpacked : bundled
  const matt = join(root, 'matt')
  // Project-local Skills keep priority over the distribution. The bundled files
  // take priority over the global copies used by older Engineering Harness installs.
  ctx.inject?.({ skills: null }, scope => filesystem.apply(scope, {
    providerName: 'engineering-harness',
    includeDefaultRoots: false,
    customSkillDirs: [join(matt, 'engineering'), join(matt, 'productivity'), join(root, 'engineering')],
    watch: false,
  }))
}
