import { join } from 'node:path'
import * as filesystem from '@deepseek-ai/dsh-skill-filesystem'

export function install({ ctx }) {
  const matt = join(import.meta.dirname, 'skills', 'matt')
  // Project-local Skills keep priority over the distribution. The bundled files
  // take priority over the global copies used by older Engineering Harness installs.
  ctx.inject?.({ skills: null }, scope => filesystem.apply(scope, {
    providerName: 'engineering-harness',
    includeDefaultRoots: false,
    customSkillDirs: [join(matt, 'engineering'), join(matt, 'productivity'), join(import.meta.dirname, 'skills', 'engineering')],
    watch: false,
  }))
}
