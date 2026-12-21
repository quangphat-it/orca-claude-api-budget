import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildDiagnostics } from '../src/worker/diagnostics.ts'
import type { Ledger } from '../src/core/budget/ledger.ts'

test('buildDiagnostics reports iterationRequests and caps detectedModels at 50 sorted by requests desc then model asc', () => {
  const ledger: Ledger = {
    tracked: [],
    excluded: [],
    incomplete: []
  }
  for (let i = 0; i < 55; i++) {
    const model = `model-${String(i).padStart(2, '0')}`
    const copies = i === 54 ? 3 : i === 53 ? 2 : 1
    for (let c = 0; c < copies; c++) {
      ledger.excluded.push({ ts: 1000, model, reasons: [] })
    }
  }
  const diag = buildDiagnostics({
    projectsDir: '/tmp/projects',
    scan: { report: null, at: null, ms: null, paused: false },
    storedRecords: 58,
    ledger,
    skips: {},
    differingCopies: 0,
    iterationRequests: 4,
    pricingMode: 'official',
    pricingLabel: 'Official',
    lastUpdateAt: null,
    problems: []
  })
  assert.equal(diag.iterationRequests, 4)
  assert.equal(diag.detectedModels.length, 50)
  assert.equal(diag.detectedModelsOmitted, 5)
  assert.deepEqual(diag.detectedModels.slice(0, 4), [
    { model: 'model-54', requests: 3, tracked: false },
    { model: 'model-53', requests: 2, tracked: false },
    { model: 'model-00', requests: 1, tracked: false },
    { model: 'model-01', requests: 1, tracked: false }
  ])
})
