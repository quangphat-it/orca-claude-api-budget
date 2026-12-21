// Sidebar dashboard: one tab per concern, all fed by the worker's `budget.dashboard` answer.
import { atom, Heading, plugin, read, set, Stack, Tab, Tabs, type PanelContext } from 'orca'
import { BreakdownTab } from './breakdown.tsx'
import { DailyChartTab } from './dailyChart.tsx'
import { DiagnosticsTab } from './diagnostics.tsx'
import { ExportTab } from './exporter.tsx'
import { OverviewTab } from './overview.tsx'
import { SettingsTab } from './settings.tsx'
import { dashboardData, dashboardError, loadDashboard } from './state.ts'
import { ErrorCallout, LoadingPlaceholder } from './shared.tsx'

const activeTab = atom('overview')

export function setup(context: PanelContext): void {
  context.subscriptions.push(plugin.on('budget.changed', () => void loadDashboard()))
  void loadDashboard()
}

export default function Dashboard() {
  const data = read(dashboardData)
  const error = read(dashboardError)
  if (!data) {
    return error ? <ErrorCallout title="Could not load the dashboard" message={error} /> : <LoadingPlaceholder />
  }
  return (
    <Stack gap="sm">
      <Heading level={2}>Claude API Budget</Heading>
      {error ? <ErrorCallout title="Could not refresh the dashboard" message={error} /> : null}
      <Tabs label="Dashboard sections" value={read(activeTab)} onChange={(value) => set(activeTab, value)}>
        <Tab value="overview" label="Overview">
          <OverviewTab snapshot={data.snapshot} settings={data.settings} />
        </Tab>
        <Tab value="daily" label="Daily chart">
          <DailyChartTab snapshot={data.snapshot} />
        </Tab>
        <Tab value="breakdown" label="Breakdown">
          <BreakdownTab snapshot={data.snapshot} />
        </Tab>
        <Tab value="settings" label="Settings">
          <SettingsTab />
        </Tab>
        <Tab value="diagnostics" label="Diagnostics">
          <DiagnosticsTab data={data} />
        </Tab>
        <Tab value="export" label="Export">
          <ExportTab />
        </Tab>
      </Tabs>
    </Stack>
  )
}
