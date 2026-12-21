import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from './package-lib.mjs'

/** @param {string[]} argv */
function parseOutDir(argv) {
  const index = argv.indexOf('--out')
  if (index === -1) return 'dist/plugin'
  const value = argv[index + 1]
  if (!value) throw new Error('--out requires a directory')
  return value
}

const root = resolve(fileURLToPath(import.meta.url), '..', '..')
const outDir = resolve(parseOutDir(process.argv.slice(2)))
const result = buildPackage({ root, outDir })

if (result.problems.length > 0) {
  for (const problem of result.problems) console.error(`ERROR: ${problem}`)
  process.exit(1)
}
console.log(`Packaged ${result.files.length} files (${result.totalBytes} B) into ${outDir}`)
for (const file of result.files) console.log(`  ${file}`)
