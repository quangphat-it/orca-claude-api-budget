export interface Limits {
  maxFiles: number
  maxTotalBytes: number
  maxEntryBytes: number
  maxSourceBytes: number
  warnFiles: number
  warnBytes: number
}
export interface PackageReport {
  ok: boolean
  errors: string[]
  warnings: string[]
  manifestAtRoot: boolean
  fileCount: number
  totalBytes: number
  largest: { path: string; bytes: number }[]
  devFiles: string[]
  limits: Limits
  files: string[]
}
export const DEFAULT_LIMITS: Limits
export function extractSpecifiers(source: string): string[]
export function classifySpecifier(specifier: string): 'relative' | 'allowed' | 'bare'
export function resolveRelativeImport(importerPath: string, specifier: string): string | null
export function collectReachableFiles(request: { root: string; entries: string[] }): { files: string[]; problems: string[] }
export function readManifest(root: string): any
export function manifestEntryPoints(manifest: any): string[]
export function manifestAssetFiles(manifest: any): string[]
export function isDevPath(relativePath: string): boolean
export function planPackageFiles(root: string): { files: string[]; problems: string[] }
export function buildPackage(options: { root: string; outDir: string }): { files: string[]; problems: string[]; totalBytes: number }
export function listFiles(dir: string): string[]
export function validatePackage(dir: string, limits?: Limits): PackageReport
export function writeReport(dir: string, report: PackageReport): string
export function formatReport(report: PackageReport): string
