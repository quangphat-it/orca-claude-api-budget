import { Button, Callout, Heading, KeyValue, List, ListItem, read, Row, Spinner, Stack, Table, Text, plugin } from 'orca'
import { localDateTime } from '../core/format/display.ts'
import type { DashboardData } from '../protocol.ts'
import { loadDashboard, maintenanceOutcome, runMaintenance } from './state.ts'
import { ErrorCallout } from './shared.tsx'

const REBUILD_NOTE =
  'Only transcripts still on disk are re-read; Claude Code deletes transcripts after 30 days by default; stored history is kept.'

const refresh = () =>
  runMaintenance(async () => {
    await plugin.request('budget.refresh', {})
    await loadDashboard()
    return 'Refreshed.'
  })

const rebuild = () =>
  runMaintenance(async () => {
    const { records } = await plugin.request('budget.rebuild', {})
    await loadDashboard()
    return `Rebuilt usage history: ${records} records.`
  })

const alignReset = () =>
  runMaintenance(async () => {
    const { message } = await plugin.request('budget.alignReset', {})
    await loadDashboard()
    return message
  })

function formatTime(timestamp: number | null, timeZone: string): string {
  return timestamp === null ? '—' : localDateTime(timestamp, timeZone, true)
}

function diagnosticsItems(data: DashboardData) {
  const { diagnostics: d, settings } = data
  const skipped = Object.entries(d.skippedLines).map(([reason, count]) => `${reason}: ${count}`).join(', ')
  return [
    { label: 'Plugin version', value: d.pluginVersion },
    { label: 'Minimum Orca version', value: d.minOrcaVersion },
    { label: 'Data source status', value: d.source.status },
    { label: 'Data source folder', value: d.source.projectsDir, code: true },
    { label: 'Files seen', value: d.source.filesSeen },
    { label: 'Last scan', value: formatTime(d.source.lastScanAt, settings.timeZone) },
    { label: 'Last scan duration', value: d.source.lastScanMs === null ? '—' : `${d.source.lastScanMs} ms` },
    { label: 'Requests with iterations', value: d.iterationRequests },
    { label: 'Records stored', value: d.records.stored },
    { label: 'Records tracked', value: d.records.tracked },
    { label: 'Records excluded', value: d.records.excluded },
    { label: 'Records incomplete', value: d.records.incomplete },
    { label: 'Skipped lines', value: skipped || 'none' },
    { label: 'Requests with differing copies', value: d.differingCopies },
    { label: 'Pricing', value: `${d.pricing.label} (${d.pricing.mode})` },
    { label: 'Official pricing version', value: d.pricing.officialVersion },
    { label: 'Pricing verified on', value: d.pricing.verifiedOn },
    { label: 'Pricing source', value: d.pricing.source },
    { label: 'Last update', value: formatTime(d.lastUpdateAt, settings.timeZone) }
  ]
}

function MaintenanceResult() {
  const outcome = read(maintenanceOutcome)
  if (outcome.busy) return <Spinner label="Working" />
  if (outcome.error) return <ErrorCallout title="Action failed" message={outcome.error} />
  return outcome.message ? <Text tone="success">{outcome.message}</Text> : null
}

function Problems(props: { data: DashboardData }) {
  const { problems, source } = props.data.diagnostics
  const all = [...problems, ...source.errors]
  if (all.length === 0) return <Text muted>No problems reported.</Text>
  return (
    <List label="Problems">
      {all.map((problem, index) => (
        <ListItem key={`${index}-${problem}`} title={problem} icon="warning" />
      ))}
    </List>
  )
}

export function DiagnosticsTab(props: { data: DashboardData }) {
  const busy = read(maintenanceOutcome).busy
  const { detectedModels: models, detectedModelsOmitted } = props.data.diagnostics
  return (
    <Stack gap="md">
      <KeyValue items={diagnosticsItems(props.data)} />
      <Heading level={3}>Detected models</Heading>
      <Table
        label="Detected models"
        columns={[
          { key: 'model', label: 'Model' },
          { key: 'requests', label: 'Requests', align: 'end' },
          { key: 'tracked', label: 'Tracked' }
        ]}
        rows={models.map((entry) => ({ key: entry.model, cells: { model: entry.model, requests: entry.requests, tracked: entry.tracked ? 'yes' : 'no' } }))}
        emptyText="No models detected yet"
        maxHeight="md"
      />
      {detectedModelsOmitted > 0 ? <Text>{'+' + detectedModelsOmitted + ' more'}</Text> : null}
      <Heading level={3}>Problems</Heading>
      <Problems data={props.data} />
      <Row gap="xs" wrap>
        <Button icon="refresh" disabled={busy} onPress={refresh}>Refresh</Button>
        <Button variant="outline" disabled={busy} onPress={rebuild}>Rebuild usage history</Button>
        <Button variant="outline" disabled={busy} onPress={alignReset}>Align budget reset</Button>
      </Row>
      <Text muted size="xs">{REBUILD_NOTE}</Text>
      <Callout tone="neutral" title="About aligning the reset">
        <Text>Aligning the budget reset is a local accounting change in this plugin. It does not reset any provider quota.</Text>
      </Callout>
      <MaintenanceResult />
    </Stack>
  )
}
