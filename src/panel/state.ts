// Panel state shared by the tabs: the latest dashboard answer, and the outcome of the
// maintenance buttons. Atoms live at module level; mounting again resets them.
import { atom, plugin, read, set } from 'orca'
import type { StoredConfig } from '../core/settings.ts'
import type { DashboardData } from '../protocol.ts'

export type SettingsDraft = { thresholds: string; aliases: string; excludedProjects: string; customProfile: string }
export type ActionOutcome = { busy: boolean; message: string | null; error: string | null }

export const dashboardData = atom<DashboardData | null>(null)
export const dashboardError = atom<string | null>(null)
export const settingsDraft = atom<SettingsDraft | null>(null)
export const maintenanceOutcome = atom<ActionOutcome>({ busy: false, message: null, error: null })

export function describeError(error: unknown): string {
  const { code, message } = error as { code?: string; message?: string }
  const text = message ?? String(error)
  return code ? `${code}: ${text}` : text
}

export function draftFromConfig(config: StoredConfig): SettingsDraft {
  return {
    thresholds: config.thresholds.join(', '),
    aliases: Object.keys(config.aliases).length > 0 ? JSON.stringify(config.aliases, null, 2) : '',
    excludedProjects: config.excludedProjects.join('\n'),
    customProfile: config.customProfile ? JSON.stringify(config.customProfile, null, 2) : ''
  }
}

export async function loadDashboard(): Promise<void> {
  try {
    const data = await plugin.request('budget.dashboard', {})
    set(dashboardData, data)
    set(dashboardError, null)
    // Seed once so a background refresh never overwrites what the person is typing.
    if (read(settingsDraft) === null) set(settingsDraft, draftFromConfig(data.config))
  } catch (error) {
    set(dashboardError, describeError(error))
  }
}

/** Runs a worker action; the outcome shows as a message or an error, never silently. */
export async function runMaintenance(action: () => Promise<string>): Promise<void> {
  set(maintenanceOutcome, { busy: true, message: null, error: null })
  try {
    set(maintenanceOutcome, { busy: false, message: await action(), error: null })
  } catch (error) {
    set(maintenanceOutcome, { busy: false, message: null, error: describeError(error) })
  }
}
