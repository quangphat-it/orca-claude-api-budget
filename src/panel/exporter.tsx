import { atom, Button, files, plugin, read, Row, set, Spinner, Stack, Text } from 'orca'
import { toCsv, type ExportRow } from '../core/export.ts'
import type { ExportPage } from '../protocol.ts'
import { describeError } from './state.ts'
import { ErrorCallout, exceedsBytes, TRACKED_ONLY } from './shared.tsx'

type ExportState = { rows: ExportRow[] | null; preparing: boolean; status: string | null; error: string | null }

const exportState = atom<ExportState>({ rows: null, preparing: false, status: null, error: null })

async function fetchAllRows(): Promise<ExportRow[]> {
  const rows: ExportRow[] = []
  let page: number | null = 0
  let exportId: string | undefined
  while (page !== null) {
    const answer: ExportPage = await plugin.request('budget.export.page', exportId ? { page, exportId } : { page })
    exportId = answer.exportId
    rows.push(...answer.rows)
    page = answer.nextPage
  }
  return rows
}

async function prepareExport(): Promise<void> {
  set(exportState, { rows: null, preparing: true, status: null, error: null })
  try {
    set(exportState, { rows: await fetchAllRows(), preparing: false, status: null, error: null })
  } catch (error) {
    set(exportState, { rows: null, preparing: false, status: null, error: describeError(error) })
  }
}

type SaveRequest = { rows: ExportRow[]; format: 'csv' | 'json' }

/** Calls files.saveAs before any await: Orca only honours it right after a press. */
function saveExport(request: SaveRequest): Promise<void> {
  const now = new Date()
  const isCsv = request.format === 'csv'
  const data = isCsv ? toCsv(request.rows) : JSON.stringify({ exportedAt: now.toISOString(), rows: request.rows }, null, 2)
  if (exceedsBytes(data, 64 * 1024 * 1024)) {
    recordSaveResult(null, 'Export exceeds the 64 MiB save limit. Try CSV or exclude some projects.')
    return Promise.resolve()
  }
  const saving = files.saveAs({
    suggestedName: `claude-api-usage-${now.toISOString().slice(0, 10)}.${request.format}`,
    mimeType: isCsv ? 'text/csv' : 'application/json',
    data
  })
  return saving.then(
    (result) => recordSaveResult(`Save ${request.format.toUpperCase()}: ${result.status}`, null),
    (error) => recordSaveResult(null, describeError(error))
  )
}

function recordSaveResult(status: string | null, error: string | null): void {
  set(exportState, { ...read(exportState), status, error })
}

export function ExportTab() {
  const state = read(exportState)
  const rows = state.rows
  return (
    <Stack gap="md">
      <Text>{`Usage export: metadata, token counts, cost and identifiers only, no prompt text. Costs are estimates (${TRACKED_ONLY}); excluded and incomplete requests are listed with their status.`}</Text>
      <Row gap="xs" wrap>
        <Button disabled={state.preparing} onPress={prepareExport}>Prepare export</Button>
        {rows ? <Button variant="outline" icon="download" onPress={() => saveExport({ rows, format: 'csv' })}>Save CSV</Button> : null}
        {rows ? <Button variant="outline" icon="download" onPress={() => saveExport({ rows, format: 'json' })}>Save JSON</Button> : null}
      </Row>
      {state.preparing ? <Spinner label="Preparing export" /> : null}
      {rows ? <Text>{`${rows.length} rows ready.`}</Text> : null}
      {state.status ? <Text tone="success">{state.status}</Text> : null}
      {state.error ? <ErrorCallout title="Export failed" message={state.error} /> : null}
    </Stack>
  )
}
