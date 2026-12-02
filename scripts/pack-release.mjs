import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const output = process.argv[2]
if (output === undefined) throw new Error('Usage: node scripts/pack-release.mjs <output-directory>')

const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, encoding: 'utf8' }).trim()
const sha = run('git', ['rev-parse', 'HEAD'])
const manifest = JSON.parse(run('git', ['show', `${sha}:ds-bot/package.json`]))
if (manifest.name !== 'engineering-harness-ds-bot' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
  throw new Error('The commit needs the Engineering Harness package name and a release version.')
}

const privatePath = /(?:^|\/)(?:\.dsh-home|\.credentials(?:\.yaml)?|\.scratch|\.worktrees|\.workbuddy|node_modules|\.env)(?:\/|$)|\.(?:bundle|log|jsonl|pem|key|p12)$/i
const forbidden = run('git', ['ls-tree', '-r', '--name-only', sha]).split('\n').filter(path => privatePath.test(path))
if (forbidden.length !== 0) throw new Error(`Private source paths: ${forbidden.join(', ')}`)

const stage = mkdtempSync(join(tmpdir(), 'engineering-harness-release-'))
try {
  const prefix = `${manifest.name}-${manifest.version}`
  const archive = `${prefix}-source.tar.gz`
  const archivePath = join(stage, archive)
  run('git', ['archive', '--format=tar.gz', `--prefix=${prefix}/`, `--output=${archivePath}`, sha])
  run('tar', ['-xzf', archivePath, '-C', stage])
  const source = join(stage, prefix)
  const [pack] = JSON.parse(run('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', stage, '--cache', join(stage, 'npm-cache'),
  ], join(source, 'ds-bot')))
  const paths = new Set(pack.files.map(file => file.path))
  const skillFiles = run('git', ['ls-tree', '-r', '--name-only', sha, '--',
    'ds-bot/src/host/skills/matt', 'ds-bot/src/host/skills/engineering'])
    .split('\n').filter(Boolean).map(path => path.slice('ds-bot/'.length))
  const required = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt', 'README.md', 'plugin.js', 'client.js',
    'cordis.patch.yml', 'src/host/skills/matt/LICENSE', 'src/host/skills/matt/REVISION', ...skillFiles]
  for (const path of required) {
    if (!paths.has(path)) throw new Error(`The plugin package is missing ${path}.`)
  }
  if (pack.name !== manifest.name || pack.version !== manifest.version || [...paths].some(path => privatePath.test(path))) {
    throw new Error('The plugin archive has unexpected metadata or private paths.')
  }
  if (!readFileSync(join(source, 'NOTICE')).equals(readFileSync(join(source, 'ds-bot', 'NOTICE')))) {
    throw new Error('The plugin NOTICE must contain the repository notice.')
  }

  const files = [archive, pack.filename]
  const checksum = path => createHash('sha256').update(readFileSync(join(stage, path))).digest('hex')
  const sums = files.map(path => `${checksum(path)}  ${path}`)
  writeFileSync(join(stage, 'SHA256SUMS.txt'), `${sums.join('\n')}\n`)
  writeFileSync(join(stage, 'SOURCE-COMMIT.txt'), `${sha}\n`)
  const destination = resolve(output)
  mkdirSync(destination, { recursive: true })
  for (const path of [...files, 'SHA256SUMS.txt', 'SOURCE-COMMIT.txt']) {
    copyFileSync(join(stage, path), join(destination, path), constants.COPYFILE_EXCL)
  }
  console.log(`${manifest.name}@${manifest.version} from ${sha}\n${sums.join('\n')}`)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
