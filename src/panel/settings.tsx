import { atom, Button, Callout, Code, Input, plugin, read, set, Stack, Text, Textarea, update } from 'orca'
import type { StoredConfig } from '../core/settings.ts'
import { describeError, settingsDraft, type SettingsDraft } from './state.ts'
import { ErrorCallout, exceedsBytes } from './shared.tsx'

type SaveOutcome = { saving: boolean; problems: string[]; saved: boolean; error: string | null }
type ParsedDraft = { config: StoredConfig | null; errors: string[] }

const saveOutcome = atom<SaveOutcome>({ saving: false, problems: [], saved: false, error: null })

const PROFILE_EXAMPLE = `{ "name": "gateway", "multiplier": 1, "models": { "claude-sonnet-5-5": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite5m": 2.5, "cacheWrite1h": 4 } } }`

function parseJson(text: string, name: string, errors: string[]): unknown {
  if (text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch (error) {
    errors.push(`${name}: invalid JSON (${(error as Error).message})`)
    return undefined
  }
}

function parseThresholds(text: string, errors: string[]): number[] {
  const parts = text.split(',').map((part) => part.trim()).filter((part) => part !== '')
  const numbers = parts.map(Number)
  const bad = parts.filter((_, index) => Number.isNaN(numbers[index]))
  if (bad.length > 0) errors.push(`thresholds: not a number: ${bad.join(', ')}`)
  return numbers.filter((value) => !Number.isNaN(value))
}

export function parseDraft(draft: SettingsDraft): ParsedDraft {
  const errors: string[] = []
  const thresholds = parseThresholds(draft.thresholds, errors)
  const aliases = parseJson(draft.aliases, 'aliases', errors) ?? {}
  const customProfile = parseJson(draft.customProfile, 'customProfile', errors) ?? null
  const excludedProjects = draft.excludedProjects.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (errors.length > 0) return { config: null, errors }
  return { config: { thresholds, aliases, excludedProjects, customProfile } as StoredConfig, errors }
}

async function saveDraft(draft: SettingsDraft): Promise<void> {
  const parsed = parseDraft(draft)
  if (!parsed.config) {
    set(saveOutcome, { saving: false, problems: parsed.errors, saved: false, error: null })
    return
  }
  if (exceedsBytes(JSON.stringify({ config: parsed.config }), 64 * 1024)) {
    set(saveOutcome, { saving: false, problems: ['Settings exceed the 64 KiB request limit.'], saved: false, error: null })
    return
  }
  set(saveOutcome, { saving: true, problems: [], saved: false, error: null })
  try {
    const { problems } = await plugin.request('budget.config.save', { config: parsed.config })
    set(saveOutcome, { saving: false, problems, saved: problems.length === 0, error: null })
  } catch (error) {
    set(saveOutcome, { saving: false, problems: [], saved: false, error: describeError(error) })
  }
}

function editDraft(field: keyof SettingsDraft, value: string): void {
  update(settingsDraft, (previous) => (previous ? { ...previous, [field]: value } : previous))
}

function SaveResult() {
  const outcome = read(saveOutcome)
  if (outcome.error) return <ErrorCallout title="Could not save" message={outcome.error} />
  if (outcome.problems.length > 0) {
    return (
      <Callout tone="danger" title="Not saved: fix these problems">
        <Stack gap="xs">
          {outcome.problems.map((problem) => (
            <Text key={problem}>{problem}</Text>
          ))}
        </Stack>
      </Callout>
    )
  }
  return outcome.saved ? <Text tone="success">Saved.</Text> : null
}

export function SettingsTab() {
  const draft = read(settingsDraft)
  const outcome = read(saveOutcome)
  if (!draft) return null
  return (
    <Stack gap="md">
      <Text>
        Budgets, window mode, status bar mode, pricing mode and the other scalar options live in Orca Settings, Plugins, Claude API Budget. The lists below are stored by the plugin and edited here.
      </Text>
      <Input label="Alert thresholds (comma-separated percentages)" value={draft.thresholds} onChange={(value) => editDraft('thresholds', value)} />
      <Textarea label="Model aliases (JSON object, alias to model id)" rows={4} value={draft.aliases} placeholder='{ "my-sonnet": "claude-sonnet-5-5" }' onChange={(value) => editDraft('aliases', value)} />
      <Textarea label="Excluded projects (one per line)" rows={3} value={draft.excludedProjects} onChange={(value) => editDraft('excludedProjects', value)} />
      <Textarea label="Custom pricing profile (JSON, USD per million tokens)" rows={8} value={draft.customProfile} onChange={(value) => editDraft('customProfile', value)} />
      <Text muted size="xs">Example shape:</Text>
      <Code block>{PROFILE_EXAMPLE}</Code>
      <SaveResult />
      <Button tone="accent" disabled={outcome.saving} onPress={() => saveDraft(draft)}>
        {outcome.saving ? 'Saving...' : 'Save'}
      </Button>
    </Stack>
  )
}
