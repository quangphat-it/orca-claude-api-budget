// Scenarios for `orca plugin check`: the states a person can meet on first look.
import { defineCheck } from 'orca/testing'
import { buildDashboard, FIXTURE_NOW } from '../../test/panel-fixtures.ts'
import { HOUR } from '../../test/helpers.ts'

const noRecords = { records: [] }

export default defineCheck({
  withinBudget: { requests: { 'budget.dashboard': buildDashboard({ settings: { sessionBudgetUsd: 50 } }) } },
  overBudget: { requests: { 'budget.dashboard': buildDashboard({ settings: { sessionBudgetUsd: 5 } }) } },
  waiting: { requests: { 'budget.dashboard': buildDashboard({ now: FIXTURE_NOW + 6 * HOUR }) } },
  rolling: { requests: { 'budget.dashboard': buildDashboard({ settings: { windowMode: 'rolling' } }) } },
  empty: { requests: { 'budget.dashboard': buildDashboard(noRecords) } }
})
