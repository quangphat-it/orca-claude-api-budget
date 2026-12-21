# Architecture

The plugin has a worker that reads Claude Code transcripts and updates the status bar, and a panel (dashboard) that asks the worker for data. Everything is local. Pure logic lives in `src/core`, side effects in `src/worker`.

## Module map

| Path | Role |
| --- | --- |
| `orca-plugin.json` | Manifest: trusted worker, settings, commands, two status bar items, one panel, capabilities. |
| `src/protocol.ts` | Panel and worker contract: request types (`budget.dashboard`, `budget.refresh`, `budget.rebuild`, `budget.alignReset`, `budget.config.save`, `budget.export.page`) and the `budget.changed` event. |
| `src/worker/main.ts` | Entry. Registers commands and panel handlers, owns timers and `fs.watch`, wires Orca calls into the tracker. |
| `src/worker/tracker.ts` | `BudgetTracker`: state, one serialized update queue, scan, merge, persist, price, publish. All side effects come in through `TrackerDeps` (storage, settings, status bar, notify, clock, env). |
| `src/worker/collector/` | `transcript-scanner.ts` (find `.jsonl` files, resolve the profile folder), `tail-reader.ts` (checkpointed incremental reads). |
| `src/worker/store/repository.ts` | Storage layout and crash-safe write order. |
| `src/worker/alerts.ts`, `diagnostics.ts` | Which budgets can alert and the alert text; dashboard diagnostics (counts and error codes only). |
| `src/core/usage/` | `transcript-record.ts` (line to request record, usage only), `request-merge.ts` (dedup merge and global index), `request.ts` (types). |
| `src/core/pricing/` | `rates.ts` (official table), `pricing-engine.ts` (request to cost, or excluded, or incomplete). |
| `src/core/budget/` | `ledger.ts` (priced/excluded/incomplete split), `windows.ts` (session anchors, rolling view), `aggregates.ts` (totals, breakdowns, daily series), `thresholds.ts`, `snapshot.ts` (everything the UI shows). |
| `src/core/format/` | `status-bar-view.ts` (text, tone, icon, tooltip), `display.ts` (money, percent, countdown, dates). |
| `src/core/settings.ts` | Validation of Orca settings and of the stored config (thresholds, aliases, excluded projects, custom profile). |
| `src/core/export.ts` | Export rows (metadata and counts only). |
| `src/panel/dashboard.tsx` | Components dashboard with tabs for overview, breakdowns, daily usage, diagnostics, export and settings. |
| `scripts/` | Packaging scripts (`package.mjs`, `validate-package.mjs`); written separately. |

`src/core` does no I/O and takes time as an argument. `src/worker` handles transcript I/O, storage and timers. The panel requests data from the worker and calls Orca files.saveAs from a button press.

## Data flow

```
fs.watch (1 s debounce) + polling (default 10 s)
  -> scanTranscripts: list *.jsonl under <config dir>/projects (recursive, includes subagents/)
  -> tail reader per file, with checkpoint
  -> parseTranscriptLine (usage metadata only)
  -> RequestIndex.upsert: global dedup, key = <profileId>:<message.id>
  -> persist: shards, then anchors and notify state, then checkpoints
  -> buildLedger: tracked / excluded / incomplete
  -> session anchors or rolling view -> computeSnapshot
  -> status bar items + threshold alerts + 'budget.changed' to the panel
```

**Triggers.** A recursive `fs.watch` on the projects folder schedules a scan 1 s after the last `.jsonl` event. A poll timer (setting, default 10 s) re-checks the watcher and scans, so a failing watcher only costs latency. A separate 30 s tick republishes the status bar without reading files. Settings changes and config saves are applied through the same queue.

**Tail reader.** For each file it keeps a checkpoint: `offset`, `size`, `mtimeMs`, `ino`, and a SHA-1 of the first up to 1024 bytes (`head`). A file is read again from byte 0 when it is smaller than the saved offset (truncation), its inode differs, or the head hash differs (replaced or rotated). If size and mtime are unchanged nothing is read. Only complete lines (ending in `\n`) are consumed; a trailing partial line stays after the offset until the next read. Files are opened read-only. Checkpoints of files that no longer exist are dropped. A checkpoint set is only reused if the stored `profileId` (first 8 hex of a SHA-1 of the lower-cased config folder path) matches the current folder.

**Parser.** A line is considered only if it contains `"usage"`, parses as JSON, and is an `assistant` entry. Skip reasons: not usage, malformed, missing `message.id`, model `<synthetic>`, `isApiErrorMessage`, bad timestamp. Only token counts, `service_tier`, `speed`, `inference_geo`, whether `fallback_credit` is non-null, model, session id, timestamp, sidechain flag, and the last segment of `cwd` are kept. Message content is not read.

**Why dedup is global.** Measured on one machine's transcripts (Claude Code 2.1.306): 13,743 lines carried `usage` but only 6,641 distinct `message.id` values, so summing lines would overcount by about 2.07x. 438 ids appeared in more than one file because forked sessions copy parent history. 119 ids had different usage in different copies (growing snapshots of one request). `requestId` was always absent, and `<synthetic>` records are API error messages. These are numbers from the author's machine, used to motivate the design; they are not guaranteed for other setups. The fixtures in `test/` are synthetic and reproduce the patterns.

**Merge.** `mergeRequests` takes the per-field maximum of each usage count, the earliest timestamp, and attribution (model, session, project) from the earliest copy, with ties broken by session id, project and model. Service tier, speed and geo take the lexicographically smallest defined value; the sidechain flag is true only if every copy is a sidechain; `fallbackCredit` is true if any copy has it. The result does not depend on the order files are read, merging a copy twice changes nothing, and replaying lines after a crash is harmless.

**Ledger.** Each merged request is priced once per ledger build. `tracked` requests feed all totals; `excluded` (unknown model) and `incomplete` (eligible model, unverified usage) are kept as counts with reasons. The ledger is rebuilt after data, pricing, alias or settings changes. Projects in the config's exclusion list are left out entirely.

## Storage schema (version 1)

| Key | Content |
| --- | --- |
| `meta` | `{ schemaVersion }`. A newer version than the plugin knows stops startup with an error instead of overwriting data. |
| `shard:<UTC day>` | `{ v, records }`: merged requests by the UTC day of their timestamp. |
| `checkpoints` | `{ v, profileId, files }`. |
| `anchors` | `{ v, anchors }`: session windows. |
| `notify` | Which thresholds have fired per scope. |
| `history` | `{ v, days }`: per UTC day `{ costNano, requests, processedTokens }` of requests pruned by retention. Only priced requests are counted, with the pricing in force at pruning time. The 0.1.0 views do not read it. |
| `config` | `StoredConfig`, written by the dashboard. |

Every storage key above except meta and config has the prefix `p:<profileId>:`. The folder setting and CLAUDE_CONFIG_DIR expand a leading ~ to the home directory. Changing profiles replaces all in-memory usage and windows with data from the selected namespace. Legacy unscoped usage keys are discarded.

**Write order.** Storage has no transactions, so a batch writes dirty shards first, then `anchors`, `notify`, and `checkpoints` last. A crash before the checkpoint write means some lines are read again, and merging makes that idempotent. An unreadable shard is deleted and reported, and checkpoints are then ignored so the transcripts are read again; invalid anchors are discarded and missing windows can be rebuilt from requests. "Align Budget Reset" writes `anchors` directly.

**Retention.** Ingestion retains the entire UTC horizon day. Pruning replaces daily totals before deleting a shard, so replay is idempotent. At each scan, whole UTC days before the horizon day are folded into `history` and removed from the index and shards. Anchors older than the horizon are dropped.

**Money.** Integer nano-USD (1e-9 USD). Official rates are nano-USD per token (equal to USD per million tokens times 1000), so list prices are exact integers. Rounding happens when a geo or custom multiplier (permille) is applied to a cost component, and in display.

## Budget windows

All intervals are half-open `[start, end)`, in UTC epoch milliseconds.

- **Session mode.** A window opens at the first tracked request not covered by an existing window and lasts the configured duration. Opened windows are persisted as anchors and never move. A late-arriving record that falls in a gap between windows opens a window clipped so it ends where the next one starts. No window is "active" after the last one ended, until a new request arrives.
- **Duration change.** Only the window still running is resized; closed windows keep their length.
- **Align Budget Reset.** Marks the local window closed through the reset millisecond. The next window may start one millisecond later.
- **Rolling mode.** `(now - duration, now]`; the "next change" is when the oldest spend ages out.
- **Day and 7-day.** "Today" is the calendar day in the configured time zone. The 7-day total is a rolling 168 hours.
- **Projection.** The snapshot also computes when spend would reach the budget at the current rate (needs at least 10 minutes of elapsed time); this is not shown in the status bar.

## Thresholds

For each enabled scope (window, daily, 7-day) a threshold fires when percent is at or above it and it has not fired for that scope key. Keys: `session:<start>`, `day:<date>`, `rolling:window`, `rolling:7d`. Session and day scopes fire once per window or day. Rolling scopes forget a threshold when percent falls below `threshold - 5`, which re-arms it. Only the highest newly crossed threshold produces a notification per pass. The fired state is saved even when notifications are disabled, so enabling them later does not replay old alerts.

## Timers and limits

- Status bar: republished by the 30 s tick and after every scan; countdown text is minute-granular. Updates are sent only when the serialized item changed.
- Dashboard refreshes on budget.changed and uses RelativeTime for the reset countdown. Export pins sorted records and pricing for ten minutes at most. Pages are capped at 900 KiB and exclude configured projects case-insensitively. The last page, a new export or a profile change releases the snapshot.
- Status bar text is cut to 64 characters and the tooltip to 256 characters (the problem line gets only the remaining space and long details can be truncated).
- `deactivate` clears timers, closes the watcher, and waits for the in-flight update.

## Packaging

The plugin runs from TypeScript sources referenced by the manifest. `npm run package` assembles a runtime tree in `dist/plugin/` (manifest, `src/`, license and docs as needed) and `npm run validate:package` checks it; custom output directories outside dist must be new, empty or marked by the packaging script. The release ref for a Git install should contain only runtime files, because Git installs copy everything but `.git/`. The tree must stay within Orca's limits: 2000 files, 50 MiB, 10 MiB panel entry, 1 MiB per TypeScript file.

## Tests

`test/` uses synthetic fixtures only; no real transcript content is committed. Run with `orca plugin test .`. `test/worker.test.ts` runs the real worker entry over Orca's mock host (`orca/testing`); these are mock-host tests, not live tests in Orca. The tracker is tested without Orca by injecting storage, clock and environment. No live Orca verification has been done.
