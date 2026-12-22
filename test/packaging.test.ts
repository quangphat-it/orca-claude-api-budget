import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_LIMITS,
  buildPackage,
  collectReachableFiles,
  listFiles,
  validatePackage
} from '../scripts/package-lib.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let root: string

function write(relativePath: string, content: string | Buffer): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function writeManifest(extra: Record<string, unknown> = {}): void {
  write('orca-plugin.json', JSON.stringify({
    id: 'x', main: 'src/main.ts',
    contributes: { panels: [{ id: 'p', icon: 'gauge', entry: 'src/panel.tsx' }] },
    ...extra
  }))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'packaging-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test('follows extensionless, .ts, index-folder, type and dynamic imports', () => {
  write('src/main.ts', "import { a } from './a'\nimport b from './b.ts'\nimport type { C } from './lib'\nexport * from './re'\nimport 'node:fs'\nimport('./lazy')\n")
  write('src/a.ts', "import type { T } from 'orca'\nexport const a = 1\n")
  write('src/b.ts', 'export default 2\n')
  write('src/lib/index.ts', 'export type C = number\n')
  write('src/re.tsx', 'export const r = 1\n')
  write('src/lazy.mjs', 'export {}\n')
  write('src/unused.ts', 'export {}\n')
  const result = collectReachableFiles({ root, entries: ['src/main.ts'] })
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.files, ['src/a.ts', 'src/b.ts', 'src/lazy.mjs', 'src/lib/index.ts', 'src/main.ts', 'src/re.tsx'])
})

test('rejects bare imports other than node:*, orca and orca/*', () => {
  write('src/main.ts', "import React from 'react'\nimport { x } from 'orca/ui'\n")
  const result = collectReachableFiles({ root, entries: ['src/main.ts'] })
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0] ?? '', /bare import 'react'/)
})

test('rejects an unresolved relative import', () => {
  write('src/main.ts', "import { x } from './missing'\n")
  const result = collectReachableFiles({ root, entries: ['src/main.ts'] })
  assert.match(result.problems[0] ?? '', /unresolved relative import '\.\/missing'/)
})

test('never copies tests, check files or dev folders', () => {
  writeManifest()
  write('src/main.ts', "import './helper.ts'\n")
  write('src/panel.tsx', 'export {}\n')
  write('src/helper.ts', 'export {}\n')
  write('src/helper.test.ts', 'export {}\n')
  write('src/helper.check.ts', 'export {}\n')
  write('test/a.test.ts', 'export {}\n')
  write('scripts/x.mjs', 'export {}\n')
  write('README.md', '# r\n')
  write('NOTES.md', 'n\n')
  write('package.json', '{}')
  const outDir = join(root, 'dist', 'plugin')
  const result = buildPackage({ root, outDir })
  assert.deepEqual(result.problems, [])
  assert.deepEqual(listFiles(outDir), ['README.md', 'orca-plugin.json', 'src/helper.ts', 'src/main.ts', 'src/panel.tsx'])
})

test('buildPackage reports problems and copies nothing on a bad import', () => {
  writeManifest()
  write('src/main.ts', "import 'lodash'\n")
  write('src/panel.tsx', 'export {}\n')
  const outDir = join(root, 'dist')
  const result = buildPackage({ root, outDir })
  assert.equal(result.problems.length, 1)
  assert.equal(existsSync(outDir), false)
})

test('validation fails on a .ts file just over 1 MiB', () => {
  writeManifest()
  write('src/main.ts', Buffer.concat([Buffer.from('export {}\n'), Buffer.alloc(1024 * 1024, 32)]))
  write('src/panel.tsx', 'export {}\n')
  const report = validatePackage(root)
  assert.equal(report.ok, false)
  assert.ok(report.errors.some((error) => /src\/main\.ts .*transpile limit/.test(error)))
})

test('validation fails when the file count exceeds the injected limit', () => {
  writeManifest()
  write('src/main.ts', 'export {}\n')
  write('src/panel.tsx', 'export {}\n')
  const report = validatePackage(root, { ...DEFAULT_LIMITS, maxFiles: 2 })
  assert.equal(report.ok, false)
  assert.ok(report.errors.some((error) => /file count 3 exceeds limit 2/.test(error)))
})

test('validation flags missing manifest files, dev files and misplaced manifest', () => {
  writeManifest()
  write('src/main.ts', 'export {}\n')
  write('src/a.test.ts', 'export {}\n')
  const report = validatePackage(root)
  assert.ok(report.errors.some((error) => /missing runtime file: src\/panel\.tsx/.test(error)))
  assert.ok(report.errors.some((error) => /dev\/test file in package: src\/a\.test\.ts/.test(error)))
  rmSync(join(root, 'orca-plugin.json'))
  assert.equal(validatePackage(root).manifestAtRoot, false)
})

test('a small valid package passes with no errors', () => {
  writeManifest()
  write('src/main.ts', 'export {}\n')
  write('src/panel.tsx', 'export {}\n')
  const report = validatePackage(root)
  assert.deepEqual(report.errors, [])
  assert.equal(report.ok, true)
})

test('packages the real repository and validates it', () => {
  const outDir = join(root, 'out')
  const result = buildPackage({ root: REPO_ROOT, outDir })
  assert.deepEqual(result.problems, [])
  const files = listFiles(outDir)
  for (const required of ['orca-plugin.json', 'src/worker/main.ts', 'src/panel/dashboard.tsx']) {
    assert.ok(files.includes(required), `${required} missing`)
  }
  assert.equal(files.some((file) => file.startsWith('test/')), false)
  assert.deepEqual(validatePackage(outDir).errors, [])
})

test('packaging refuses unrelated nonempty outputs and protects source trees', () => {
  writeManifest()
  write('src/main.ts', 'export {}')
  write('src/panel.tsx', 'export {}')
  write('other/user.txt', 'preserve')
  assert.ok(buildPackage({ root, outDir: join(root, 'other') }).problems.length)
  assert.ok(existsSync(join(root, 'other/user.txt')))
  assert.ok(buildPackage({ root, outDir: root }).problems.length)
  const outDir = join(root, 'out')
  assert.deepEqual(buildPackage({ root, outDir }).problems, [])
  assert.ok(existsSync(join(outDir, '.qfa-package-output')))
  assert.deepEqual(buildPackage({ root, outDir }).problems, [])
})

test('repackaging dist/plugin tolerates the .orca folder Orca writes when the folder is dev-loaded', () => {
  writeManifest()
  write('src/main.ts', 'export {}')
  write('src/panel.tsx', 'export {}')
  const outDir = join(root, 'dist', 'plugin')
  assert.deepEqual(buildPackage({ root, outDir }).problems, [])
  write('dist/plugin/.orca/types/tsconfig.json', '{}')
  assert.deepEqual(buildPackage({ root, outDir }).problems, [])
  assert.ok(existsSync(join(outDir, 'src/main.ts')))
})

test('documentation describes implemented dashboard and export isolation', () => {
  for (const file of ['README.md', 'ARCHITECTURE.md', 'CHANGELOG.md']) {
    const doc = readFileSync(join(REPO_ROOT, file), 'utf8')
    assert.doesNotMatch(doc, /still being written|panel was not written|only place that touches .*Orca/)
    assert.ok(/pinned|pins/i.test(doc))
  }
})

test('a marked source checkout cannot be mistaken for a generated plugin', () => {
  writeManifest()
  write('src/main.ts', 'export {}')
  write('src/panel.tsx', 'export {}')
  write('other/src/main.ts', 'important')
  write('other/orca-plugin.json', '{}')
  write('other/.qfa-package-output', '')
  assert.ok(buildPackage({ root, outDir: join(root, 'other') }).problems.length)
  assert.equal(readFileSync(join(root, 'other/src/main.ts'), 'utf8'), 'important')
})
