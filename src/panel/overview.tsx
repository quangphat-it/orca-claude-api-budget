import { Callout, Card, EmptyState, KeyValue, Progress, RelativeTime, Row, Stack, Text } from 'orca'
import type { BudgetSnapshot, PeriodBudget } from '../core/budget/snapshot.ts'
import type { BudgetSettings } from '../core/settings.ts'
import { budgetUsd, estimate, localDateTime, percent, tokens } from '../core/format/display.ts'
import { TRACKED_ONLY } from './shared.tsx'

type OverviewProps = { snapshot: BudgetSnapshot; settings: BudgetSettings }

const clampForProgress = (value: number): number => Math.min(100, Math.max(0, value))

function WindowCard(props: OverviewProps) {
  const { window } = props.snapshot
  const isRolling = window.kind === 'rolling'
  const resetLabel = isRolling ? 'Oldest spend ages out' : 'Resets'
  if (!window.active) {
    return (
      <EmptyState
        title="No active session: the next tracked request starts one"
        description={`Budget window of ${props.settings.sessionHours} h, ${TRACKED_ONLY}.`}
        icon="gauge"
      />
    )
  }
  return (
    <Card title={`Current budget window (${TRACKED_ONLY})`}>
      <Stack gap="sm">
        <Progress label="Budget used" value={clampForProgress(window.percent)} />
        <KeyValue
          items={[
            { label: 'Budget', value: budgetUsd(window.budgetNano) },
            { label: 'Used', value: `${estimate(window.spentNano)} (${percent(window.percent)})` },
            { label: 'Remaining', value: estimate(window.remainingNano) },
            { label: 'Window length', value: `${props.settings.sessionHours} h (${window.kind})` },
            { label: `${resetLabel} at`, value: window.nextChangeAt ? localDateTime(window.nextChangeAt, props.settings.timeZone, true) : '—' }
          ]}
        />
        {window.nextChangeAt ? (
          <Text>
            {resetLabel} in <RelativeTime at={window.nextChangeAt} format="duration" />
          </Text>
        ) : null}
        {window.overNano > 0 ? (
          <Callout tone="danger" title="Over budget">
            <Text>{`${estimate(window.overNano)} over the budget for this window.`}</Text>
          </Callout>
        ) : null}
      </Stack>
    </Card>
  )
}

function periodItems(budget: PeriodBudget, name: string): { label: string; value: string }[] {
  if (!budget) return []
  return [
    { label: `${name} budget`, value: budgetUsd(budget.budgetNano) },
    { label: `${name} remaining`, value: estimate(budget.remainingNano) },
    { label: `${name} used`, value: percent(budget.percent) }
  ]
}

function TodayCard(props: { snapshot: BudgetSnapshot }) {
  const { today } = props.snapshot
  const cacheHit = today.cacheHitRate === null ? '—' : percent(today.cacheHitRate * 100)
  const average = today.requests > 0 ? estimate(Math.round(today.costNano / today.requests)) : '—'
  return (
    <Card title={`Today ${today.day} (${TRACKED_ONLY})`}>
      <KeyValue
        items={[
          { label: 'Cost', value: estimate(today.costNano) },
          { label: 'Processed tokens', value: tokens(today.processedTokens) },
          { label: 'Input', value: tokens(today.tokens.input) },
          { label: 'Output', value: tokens(today.tokens.output) },
          { label: 'Cache read', value: tokens(today.tokens.cacheRead) },
          { label: 'Cache write', value: tokens(today.tokens.cacheWrite) },
          { label: 'Requests', value: today.requests },
          { label: 'Sessions', value: today.sessions },
          { label: 'Average cost per request', value: average },
          { label: 'Cache hit rate', value: cacheHit },
          ...periodItems(today.budget, 'Daily')
        ]}
      />
    </Card>
  )
}

function WeekCard(props: { snapshot: BudgetSnapshot }) {
  const { week } = props.snapshot
  return (
    <Card title={`Last 7 days, rolling 168 h (${TRACKED_ONLY})`}>
      <KeyValue
        items={[
          { label: 'Cost', value: estimate(week.costNano) },
          { label: 'Processed tokens', value: tokens(week.processedTokens) },
          { label: 'Average per day', value: estimate(week.averageDailyNano) },
          ...periodItems(week.budget, 'Weekly')
        ]}
      />
    </Card>
  )
}

function listModels(models: readonly { model: string; count: number }[], omitted: number): string {
  return models.map((entry) => `${entry.model} (${entry.count})`).join(', ') + (omitted > 0 ? ' +' + omitted + ' more' : '')
}

function ExclusionCallout(props: { snapshot: BudgetSnapshot }) {
  const { exclusions } = props.snapshot
  const { excluded, incomplete } = exclusions.week
  if (excluded === 0 && incomplete === 0) return null
  return (
    <Callout tone="warning" title="Some requests are NOT in these totals">
      <Stack gap="xs">
        <Text>{`Last 7 days: ${excluded} request(s) with unknown models and ${incomplete} with incomplete usage are not counted.`}</Text>
        {exclusions.excludedModels.length > 0 ? <Text>{`Unknown models: ${listModels(exclusions.excludedModels, exclusions.excludedModelsOmitted)}`}</Text> : null}
        {exclusions.incompleteModels.length > 0 ? <Text>{`Incomplete usage: ${listModels(exclusions.incompleteModels, exclusions.incompleteModelsOmitted)}`}</Text> : null}
      </Stack>
    </Callout>
  )
}

export function OverviewTab(props: OverviewProps) {
  return (
    <Stack gap="md">
      <WindowCard snapshot={props.snapshot} settings={props.settings} />
      <ExclusionCallout snapshot={props.snapshot} />
      <Row wrap gap="md" align="start">
        <TodayCard snapshot={props.snapshot} />
        <WeekCard snapshot={props.snapshot} />
      </Row>
    </Stack>
  )
}
