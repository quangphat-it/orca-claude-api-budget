import { atom, EmptyState, read, Select, set, Stack, Table, Text } from 'orca'
import type { BudgetSnapshot } from '../core/budget/snapshot.ts'
import { chartRows, peakLabel, type ChartUnit } from './chart.ts'
import { TRACKED_ONLY } from './shared.tsx'

const chartUnit = atom<ChartUnit>('usd')

const UNIT_OPTIONS = [
  { value: 'usd', label: 'USD (estimated)' },
  { value: 'tokens', label: 'Million tokens' }
]

const COLUMNS = [
  { key: 'day', label: 'Day' },
  { key: 'amount', label: 'Total', align: 'end' as const },
  { key: 'bar', label: 'Relative size' }
]

export function DailyChartTab(props: { snapshot: BudgetSnapshot }) {
  const { daily } = props.snapshot
  const unit = read(chartUnit)
  if (daily.every((point) => point.requests === 0)) {
    return <EmptyState title="No usage in the last 30 days" description={TRACKED_ONLY} icon="bar-chart-3" />
  }
  return (
    <Stack gap="sm">
      <Select label="Unit" value={unit} options={UNIT_OPTIONS} onChange={(value) => set(chartUnit, value === 'tokens' ? 'tokens' : 'usd')} />
      <Text muted size="xs">{`Last 30 days by calendar day, ${TRACKED_ONLY}. ${peakLabel(daily, unit)}.`}</Text>
      <Table
        label="Daily totals"
        columns={COLUMNS}
        rows={chartRows(daily, unit).map((row) => ({ key: row.day, cells: row }))}
        maxHeight="lg"
      />
    </Stack>
  )
}
