import { Card, EmptyState, Heading, KeyValue, Stack, Table, Text } from 'orca'
import type { BreakdownRow } from '../core/budget/aggregates.ts'
import type { BudgetSnapshot } from '../core/budget/snapshot.ts'
import { estimate, percent, tokens } from '../core/format/display.ts'

export const BREAKDOWN_LABEL = 'Last 7 days · tracked Claude models only'
const MAX_ROWS = 25

const COLUMNS = [
  { key: 'name', label: 'Name', minWidth: 'md' as const },
  { key: 'requests', label: 'Requests', align: 'end' as const },
  { key: 'input', label: 'Input', align: 'end' as const },
  { key: 'output', label: 'Output', align: 'end' as const },
  { key: 'cache', label: 'Cache tokens', align: 'end' as const },
  { key: 'cost', label: 'Cost', align: 'end' as const },
  { key: 'share', label: 'Share', align: 'end' as const }
]

function toRows(rows: readonly BreakdownRow[]) {
  return rows.slice(0, MAX_ROWS).map((row) => ({
    key: row.label,
    cells: {
      name: row.label,
      requests: row.requests,
      input: tokens(row.tokens.input),
      output: tokens(row.tokens.output),
      cache: tokens(row.tokens.cacheRead + row.tokens.cacheWrite),
      cost: estimate(row.costNano),
      share: percent(row.share, 1)
    }
  }))
}

function BreakdownTable(props: { title: string; rows: readonly BreakdownRow[] }) {
  return (
    <Stack gap="xs">
      <Heading level={3}>{props.title}</Heading>
      <Table
        label={`${props.title} (${BREAKDOWN_LABEL})`}
        columns={COLUMNS}
        rows={toRows(props.rows)}
        emptyText="No tracked requests in the last 7 days"
        maxHeight="md"
      />
    </Stack>
  )
}

export function BreakdownTab(props: { snapshot: BudgetSnapshot }) {
  const { week, models, projects, sessions } = props.snapshot
  if (week.requests === 0) {
    return <EmptyState title="No tracked requests in the last 7 days" description={BREAKDOWN_LABEL} icon="layers" />
  }
  return (
    <Stack gap="md">
      <Text muted>{BREAKDOWN_LABEL}</Text>
      <Card title="Cost categories">
        <KeyValue
          items={[
            { label: 'Input', value: estimate(week.breakdown.input) },
            { label: 'Output', value: estimate(week.breakdown.output) },
            { label: 'Cache read', value: estimate(week.breakdown.cacheRead) },
            { label: 'Cache write', value: estimate(week.breakdown.cacheWrite) },
            { label: 'Web search', value: estimate(week.breakdown.webSearch) }
          ]}
        />
      </Card>
      <BreakdownTable title="Models" rows={models} />
      <BreakdownTable title="Projects" rows={projects} />
      <BreakdownTable title="Sessions" rows={sessions} />
    </Stack>
  )
}
