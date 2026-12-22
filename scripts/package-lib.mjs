// Shared logic for packaging and validating the Orca plugin release tree.
import {
  copyFileSync, existsSync, mkdirSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * @typedef {{ maxFiles: number, maxTotalBytes: number, maxEntryBytes: number, maxSourceBytes: number,
 *   warnFiles: number, warnBytes: number }} Limits
 * @typedef {{ root: string, entries: string[] }} ScanRequest
 * @typedef {{ files: string[], problems: string[] }} ScanResult
 */

const MIB = 1024 * 1024

/** @type {Limits} */
export const DEFAULT_LIMITS = {
  maxFiles: 2000,
  maxTotalBytes: 50 * MIB,
  maxEntryBytes: 10 * MIB,
  maxSourceBytes: 1 * MIB,
  warnFiles: 30,
  warnBytes: 1_000_000
}

// Same order Orca uses when an import specifier has no exact match.
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs']
const SCANNABLE = /\.(?:[cm]?[jt]sx?)$/
const TRANSPILED = /\.(?:ts|tsx|mts)$/
const OPTIONAL_ROOT_FILES = ['LICENSE', 'README.md', 'CHANGELOG.md']
const MANIFEST_NAME = 'orca-plugin.json'

const STATIC_IMPORT = /(?:^|[\s;}])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

const DEV_PATH_PATTERNS = [
  /(^|\/)(test|tests|__tests__|fixtures?|scripts|\.orca|node_modules|\.git)\//,
  /\.(test|spec|check)\.[cm]?[jt]sx?$/,
  /(^|\/)(package-lock\.json|package\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json)$/
]

/** @param {string} path */
const toPosix = (path) => path.split(sep).join('/')

/**
 * @param {string} source
 * @returns {string[]}
 */
export function extractSpecifiers(source) {
  const found = []
  for (const pattern of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
    for (const match of source.matchAll(pattern)) found.push(match[1])
  }
  return found
}

/**
 * @param {string} specifier
 * @returns {'relative' | 'allowed' | 'bare'}
 */
export function classifySpecifier(specifier) {
  if (/^\.\.?(\/|$)/.test(specifier)) return 'relative'
  if (specifier.startsWith('node:') || specifier === 'orca' || specifier.startsWith('orca/')) return 'allowed'
  return 'bare'
}

/**
 * @param {string} importerPath absolute path of the importing file
 * @param {string} specifier relative specifier
 * @returns {string | null} absolute resolved path
 */
export function resolveRelativeImport(importerPath, specifier) {
  const base = resolve(dirname(importerPath), specifier)
  const candidates = [
    base,
    ...RESOLVE_EXTENSIONS.map((ext) => base + ext),
    ...RESOLVE_EXTENSIONS.map((ext) => join(base, `index${ext}`))
  ]
  return candidates.find((path) => existsSync(path) && statSync(path).isFile()) ?? null
}

/**
 * Resolves one file's imports; returns newly found files and problems.
 * @param {{ root: string, file: string }} target
 * @returns {{ next: string[], problems: string[] }}
 */
function scanFileImports({ root, file }) {
  const next = []
  const problems = []
  const label = toPosix(relative(root, file))
  for (const specifier of extractSpecifiers(readFileSync(file, 'utf8'))) {
    const kind = classifySpecifier(specifier)
    if (kind === 'allowed') continue
    if (kind === 'bare') {
      problems.push(`${label}: bare import '${specifier}' is not allowed (only relative, node:*, orca, orca/*)`)
      continue
    }
    const resolved = resolveRelativeImport(file, specifier)
    if (resolved === null) problems.push(`${label}: unresolved relative import '${specifier}'`)
    else next.push(resolved)
  }
  return { next, problems }
}

/**
 * Collects every file reachable from the entries through imports.
 * @param {ScanRequest} request
 * @returns {ScanResult}
 */
export function collectReachableFiles({ root, entries }) {
  const problems = []
  const seen = new Set()
  const queue = []
  for (const entry of entries) {
    const absolute = resolve(root, entry)
    if (existsSync(absolute) && statSync(absolute).isFile()) queue.push(absolute)
    else problems.push(`entry file not found: ${entry}`)
  }
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.pop())
    if (seen.has(file)) continue
    seen.add(file)
    if (!SCANNABLE.test(file)) continue
    const result = scanFileImports({ root, file })
    problems.push(...result.problems)
    queue.push(...result.next)
  }
  const files = [...seen].map((path) => toPosix(relative(root, path))).sort()
  return { files, problems }
}

/**
 * @param {string} root
 * @returns {any}
 */
export function readManifest(root) {
  const manifestPath = join(root, MANIFEST_NAME)
  if (!existsSync(manifestPath)) throw new Error(`${MANIFEST_NAME} not found at package root ${root}`)
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

/**
 * @param {any} manifest
 * @returns {string[]}
 */
export function manifestEntryPoints(manifest) {
  const contributes = manifest.contributes ?? {}
  const entries = [manifest.main]
  for (const group of [contributes.panels, contributes.customEditors]) {
    for (const item of group ?? []) entries.push(item.entry)
  }
  return entries.filter((entry) => typeof entry === 'string')
}

/** Icon names such as "gauge" are not files; only path-like values are. */
const looksLikeFilePath = (value) => typeof value === 'string' && /[/\\]|\.[a-z0-9]{2,5}$/i.test(value)

/**
 * @param {any} manifest
 * @returns {string[]} asset files declared in the manifest
 */
export function manifestAssetFiles(manifest) {
  const contributes = manifest.contributes ?? {}
  const declared = [manifest.icon, manifest.cover]
  for (const group of [contributes.panels, contributes.customEditors]) {
    for (const item of group ?? []) declared.push(item.icon)
  }
  return [...new Set(declared.filter(looksLikeFilePath))]
}

/**
 * @param {string} relativePath posix path inside the package
 * @returns {boolean}
 */
export function isDevPath(relativePath) {
  if (DEV_PATH_PATTERNS.some((pattern) => pattern.test(relativePath))) return true
  const isRootDoc = !relativePath.includes('/') && relativePath.endsWith('.md')
  return isRootDoc && !OPTIONAL_ROOT_FILES.includes(relativePath)
}

/**
 * @param {string} root
 * @returns {{ files: string[], problems: string[] }} manifest-referenced non-source files to ship
 */
function planStaticFiles(root) {
  const manifest = readManifest(root)
  const files = [MANIFEST_NAME]
  const problems = []
  for (const name of OPTIONAL_ROOT_FILES) if (existsSync(join(root, name))) files.push(name)
  for (const asset of manifestAssetFiles(manifest)) {
    const absolute = resolve(root, asset)
    const inside = !relative(root, absolute).startsWith('..') && !isAbsolute(relative(root, absolute))
    if (inside && existsSync(absolute)) files.push(toPosix(relative(root, absolute)))
    else problems.push(`manifest asset missing or outside package: ${asset}`)
  }
  return { files, problems }
}

/**
 * Computes the full list of files that belong in the release tree.
 * @param {string} root
 * @returns {{ files: string[], problems: string[] }}
 */
export function planPackageFiles(root) {
  const manifest = readManifest(root)
  const reachable = collectReachableFiles({ root, entries: manifestEntryPoints(manifest) })
  const statics = planStaticFiles(root)
  const files = [...new Set([...statics.files, ...reachable.files])].sort()
  const problems = [...reachable.problems, ...statics.problems]
  for (const file of files) if (isDevPath(file)) problems.push(`dev file would be shipped: ${file}`)
  return { files, problems }
}

const OUTPUT_MARKER = '.qfa-package-output'

/** @param {string} base @param {string} candidate */
function inside(base, candidate) {
  const path = relative(base, candidate)
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

/** @param {string} name */
function isOrcaGenerated(name) {
  return name === '.orca' || name.startsWith('.orca/') || name.startsWith('.orca\\')
}

/** @param {string} root @param {string} outDir @param {string[]} files */
function outputProblem(root, outDir, files) {
  if (!relative(root, outDir) || inside(outDir, root)) return 'Refusing to package over the repository or its parent'
  for (let path = outDir; dirname(path) !== path; path = dirname(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return 'Refusing a linked output path'
  }
  if (!existsSync(outDir)) return null
  if (!statSync(outDir).isDirectory()) return 'Output must be a directory'
  if (!readdirSync(outDir).length) return null
  const marker = join(outDir, OUTPUT_MARKER)
  const marked = lstatSync(marker, { throwIfNoEntry: false })?.isFile()
  const standard = !relative(join(root, 'dist', 'plugin'), outDir)
  if (!inside(join(root, 'dist'), outDir) && !marked) return 'Refusing unmarked, nonempty output outside dist'
  if (existsSync(join(outDir, MANIFEST_NAME)) && existsSync(join(outDir, 'src'))) {
    const generated = marked && readFileSync(marker, 'utf8') === JSON.stringify(files)
    if (!standard && !generated) return 'Refusing to overwrite a plugin source tree'
    if (standard && readManifest(outDir).id !== readManifest(root).id) return 'Unexpected plugin in output folder'
    // Orca writes .orca/ into a dev-loaded folder and skips it when loading, so it is not a stray file.
    if (listFiles(outDir).some((name) => !isOrcaGenerated(name) && (!lstatSync(join(outDir, name)).isFile() ||
      (name !== OUTPUT_MARKER && !files.includes(name))))) {
      return 'Refusing to overwrite a plugin tree with unexpected files'
    }
  }
  return null
}

/**
 * Copies the release tree only after validating the destination.
 * @param {{ root: string, outDir: string }} options
 * @returns {{ files: string[], problems: string[], totalBytes: number }}
 */
export function buildPackage({ root, outDir }) {
  const plan = planPackageFiles(root)
  if (plan.problems.length > 0) return { ...plan, totalBytes: 0 }
  outDir = resolve(outDir)
  const problem = outputProblem(root, outDir, plan.files)
  if (problem) return { ...plan, problems: [problem], totalBytes: 0 }
  const pluginTree = existsSync(join(outDir, MANIFEST_NAME)) && existsSync(join(outDir, 'src'))
  if (!pluginTree) rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  if (relative(join(root, 'dist', 'plugin'), outDir)) writeFileSync(join(outDir, OUTPUT_MARKER), JSON.stringify(plan.files))
  let totalBytes = 0
  for (const file of plan.files) {
    const target = join(outDir, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, file), target)
    totalBytes += statSync(target).size
  }
  return { ...plan, totalBytes }
}

/**
 * @param {string} dir
 * @returns {string[]} posix relative paths of all files under dir
 */
export function listFiles(dir) {
  const result = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else result.push(toPosix(relative(dir, full)))
    }
  }
  walk(dir)
  return result.sort()
}

/**
 * @param {{ sizes: Map<string, number>, entries: string[], limits: Limits }} input
 * @returns {string[]} limit violations
 */
function checkLimits({ sizes, entries, limits }) {
  const errors = []
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  if (sizes.size > limits.maxFiles) errors.push(`file count ${sizes.size} exceeds limit ${limits.maxFiles}`)
  if (total > limits.maxTotalBytes) errors.push(`total size ${total} B exceeds limit ${limits.maxTotalBytes} B`)
  for (const [file, size] of sizes) {
    if (TRANSPILED.test(file) && size > limits.maxSourceBytes) {
      errors.push(`${file} is ${size} B, above the ${limits.maxSourceBytes} B transpile limit`)
    }
  }
  for (const entry of entries) {
    const size = sizes.get(entry) ?? 0
    if (size > limits.maxEntryBytes) errors.push(`entry ${entry} is ${size} B, above ${limits.maxEntryBytes} B`)
  }
  return errors
}

/**
 * @param {{ fileCount: number, totalBytes: number, limits: Limits }} input
 * @returns {string[]} optimization warnings
 */
function checkTargets({ fileCount, totalBytes, limits }) {
  const warnings = []
  if (fileCount >= limits.warnFiles) warnings.push(`${fileCount} runtime files (target: fewer than ${limits.warnFiles})`)
  if (totalBytes >= limits.warnBytes) warnings.push(`${totalBytes} B total (target: below ${limits.warnBytes} B)`)
  return warnings
}

/**
 * Inspects a packaged directory and reports limit compliance.
 * @param {string} dir
 * @param {Limits} [limits]
 */
export function validatePackage(dir, limits = DEFAULT_LIMITS) {
  const files = listFiles(dir)
  const sizes = new Map(files.map((file) => [file, statSync(join(dir, file)).size]))
  const totalBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  const errors = []
  const manifestAtRoot = files.includes(MANIFEST_NAME)
  if (!manifestAtRoot) errors.push(`${MANIFEST_NAME} is not at the package root`)
  let entries = []
  if (manifestAtRoot) {
    const manifest = readManifest(dir)
    entries = manifestEntryPoints(manifest)
    errors.push(...checkManifestReferences({ dir, manifest, files }))
  }
  errors.push(...checkLimits({ sizes, entries, limits }))
  const devFiles = files.filter(isDevPath)
  for (const file of devFiles) errors.push(`dev/test file in package: ${file}`)
  const largest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([path, bytes]) => ({ path, bytes }))
  const warnings = checkTargets({ fileCount: files.length, totalBytes, limits })
  return {
    ok: errors.length === 0, errors, warnings, manifestAtRoot, fileCount: files.length, totalBytes,
    largest, devFiles, limits, files
  }
}

/**
 * @param {{ dir: string, manifest: any, files: string[] }} input
 * @returns {string[]} missing files and import problems in the packaged copy
 */
function checkManifestReferences({ dir, manifest, files }) {
  const problems = []
  const entries = manifestEntryPoints(manifest)
  for (const file of [...entries, ...manifestAssetFiles(manifest)]) {
    if (!files.includes(file)) problems.push(`manifest references missing runtime file: ${file}`)
  }
  problems.push(...collectReachableFiles({ root: dir, entries }).problems)
  return problems
}

/**
 * @param {string} dir
 * @param {ReturnType<typeof validatePackage>} report
 * @returns {string} path of the written report
 */
export function writeReport(dir, report) {
  const reportPath = resolve(dir, '..', 'package-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  return reportPath
}

/**
 * @param {ReturnType<typeof validatePackage>} report
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [
    `runtime files: ${report.fileCount}`,
    `total size: ${report.totalBytes} B`,
    'largest files:',
    ...report.largest.map((item) => `  ${String(item.bytes).padStart(8)}  ${item.path}`),
    ...report.warnings.map((warning) => `WARNING: ${warning}`),
    ...report.errors.map((error) => `ERROR: ${error}`),
    report.ok ? 'package OK' : 'package INVALID'
  ]
  return lines.join('\n')
}
