// The panel ↔ worker contract, declared once for both sides.
import type { BudgetSnapshot } from './core/budget/snapshot.ts'
import type { ExportRow } from './core/export.ts'
import type { BudgetSettings, StoredConfig } from './core/settings.ts'
import type { Diagnostics } from './worker/diagnostics.ts'

export type DashboardData = {
  snapshot: BudgetSnapshot
  settings: BudgetSettings
  config: StoredConfig
  diagnostics: Diagnostics
}

export type ExportPage = { exportId: string; rows: ExportRow[]; total: number; nextPage: number | null }

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    'budget.dashboard': { input: Record<string, never>; output: DashboardData }
    'budget.refresh': { input: Record<string, never>; output: { ok: true } }
    'budget.rebuild': { input: Record<string, never>; output: { ok: true; records: number } }
    'budget.alignReset': { input: Record<string, never>; output: { message: string } }
    'budget.config.save': { input: { config: StoredConfig }; output: { problems: string[] } }
    'budget.export.page': { input: { page: number; exportId?: string }; output: ExportPage }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    /** Sent after new usage, a setting change or a window change; panels re-request the dashboard. */
    'budget.changed': { generatedAt: number }
  }
}
