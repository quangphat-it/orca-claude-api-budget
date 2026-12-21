import { resolve } from 'node:path'
import { formatReport, validatePackage, writeReport } from './package-lib.mjs'

const dirArgument = process.argv[2]
if (!dirArgument) {
  console.error('usage: node scripts/validate-package.mjs <packaged-dir>')
  process.exit(1)
}
const dir = resolve(dirArgument)
const report = validatePackage(dir)
const reportPath = writeReport(dir, report)
console.log(formatReport(report))
console.log(`report written to ${reportPath}`)
process.exit(report.ok ? 0 : 1)
