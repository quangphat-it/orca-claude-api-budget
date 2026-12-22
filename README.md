# Claude API Budget (Orca plugin)

Shows an **estimated** Claude Code API spend in Orca's status bar and checks it against a **local budget** you configure (for example $15 per 5 hours). Spend is computed from Claude Code's local transcripts at Anthropic list prices.

Status: version 0.1.0. Covered by automated tests (including Orca's mock host, `orca/testing`) and checked live as a development plugin in Orca 1.4.316 on Windows: both status bar items appear and update on their own. Not yet checked live: the dashboard, threshold notifications, and state after an Orca restart.

## Estimate, budget, and billed cost

| Term | Meaning |
| --- | --- |
| Estimated spend | Token usage read from Claude Code transcripts, priced locally at Anthropic list prices (or a custom profile). Every figure is prefixed with `~`. |
| Configured budget | A number you set in Orca settings. It is local accounting, not a provider quota, and the plugin never talks to a provider. |
| Provider-billed cost or balance | Not supported in 0.1.0. |

The estimate can differ from a gateway bill if a call never reaches a transcript. Claude Code deletes transcripts after 30 days by default (`cleanupPeriodDays`). The plugin keeps its own request history in Orca storage, so older spend is not lost. "Rebuild Usage History" only re-reads transcripts still on disk; it does not delete stored requests.

## Status bar

Two items, both with `~` on money:

| Mode | Example |
| --- | --- |
| Detailed (default) | `5h: ~$6.42/$15 · 43% · 2h34m` |
| Compact | `5h: 43%` |
| Remaining | `5h: ~$8.58 left · 2h34m` |
| 7-day, no weekly budget | `7d: ~$38.56` |
| 7-day, weekly budget set | `7d: ~$38.56/$100 · 39%` |

Details:

- The `5h` label follows the Window length setting (`2.5h`, `8h`, ...). The 7-day item is a rolling 168 hours and can be hidden ("Show the 7-day status bar item").
- The countdown (`2h34m`) is shown only in session mode. When over budget, Detailed shows the percentage above 100 and Remaining shows `~$X over`.
- With no running session window: `5h: ~$0.00/$15 · waiting` (Compact: `5h: idle`).
- Tone: below 70 % `success`, 70 % and above `warning`, 90 % and above `danger`. With no 7-day budget the 7-day item is `neutral`. Either item is raised to at least `warning` when unknown-model or incomplete requests fall in its scope (window or 7 days), or when the transcript source has a problem. The icon switches to a warning icon at 80 % or when flagged, and to an error icon at 100 %.
- Text is capped at 64 characters and the tooltip at 256 (Orca's limits).
- Tooltip: window spend, budget, percent and remaining (or over); reset time (session) or when the oldest spend ages out (rolling); today and 7-day totals; the count of unknown-model and incomplete requests not counted; the pricing label and "estimate"; last update time; a short problem line if the transcript source is failing.
- Orca has no colour, progress-bar or popover API. Clicking an item runs "Open Dashboard", which shows a summary notification; open the dashboard from Orca's sidebar.

## Requirements and access

- Orca 1.4.248 or newer (`engines.orca`).
- The plugin runs as a `trusted-worker`. Workers are not sandboxed; the plugin needs `node:fs` to read Claude Code transcripts: `~/.claude/projects/**/*.jsonl`, or under `CLAUDE_CONFIG_DIR`, or under the folder set in "Claude config folder". Files are opened read-only and never modified. Orca asks you to approve this access on install.
- Capabilities: `storage:own`, `settings:own`, `notifications:show`.
- No network access, no telemetry. Prompt and response text is never stored: usage metadata includes timestamps, identifiers, model, token counts, flags and the last working folder name. File checkpoints also retain transcript paths.

## Install locally

```
npm install          # dev tooling only (typescript, @types/node); no runtime dependencies
npm run package      # builds the runtime tree in dist/plugin/
```

Then either Orca Settings → Plugins → Turn on plugins → Development folders… and add `dist/plugin`, or:

```
orca plugin dev load dist/plugin
```

Approve the worker access when asked, then check that the `5h` and `7d` status bar items appear. You can also run `orca plugin validate dist/plugin` and `orca plugin inspect dist/plugin`.

## Install from Git

Release tags point to a commit that holds only the runtime files (branch `release`); `main` holds the development sources. Always install a pinned tag:

```
orca plugin install https://github.com/quangphat-it/orca-claude-api-budget.git#v0.1.0
```

or `orca plugin install quangphat-it/orca-claude-api-budget@v0.1.0`, or paste the URL in Orca Settings → Plugins → Install from Git. Without a ref Orca picks the newest `vX.Y.Z` tag. Orca then lists the access the plugin asks for (see above); approve it, and the plugin installs as `quangphat-it.qfa-claude-api-budget`. If you also loaded `dist/plugin` as a development folder, unload it first (`orca plugin dev unload dist/plugin`) so the two copies do not both show status bar items.

Orca limits an install to 2000 files and 50 MiB, a panel entry to 10 MiB, and each TypeScript file to 1 MiB; the 0.1.0 release tree has 37 files and about 165 KB.

## Configure

Settings → Plugins → Claude API Budget:

| Setting | Default | Notes |
| --- | --- | --- |
| Session budget (USD) | 15 | 0.01 to 100000. Budget per window. |
| Window length (hours) | 5 | 0.25 to 168. A change applies only to the window currently running. |
| Budget window | Session | Session: a window starts at the first tracked request after the previous one ended and lasts the window length. Rolling windows and weekly totals cover (now - duration, now], including the current instant. A fixed schedule is deferred to 0.2. |
| Daily budget (USD) | 0 (off) | Calendar day in the configured time zone. |
| 7-day budget (USD) | 0 (off) | Rolling 168 hours. |
| Status bar mode | Detailed | Detailed, Compact, Remaining. The command "Change Status Bar Mode" cycles them. |
| Show the 7-day item | on | |
| Automatic tracking | on | Off stops reading transcripts; the tooltip says so. |
| Budget notifications | on | See below. |
| Notify when a new session window starts | off | Only in session mode, and only if the window started in the last 10 minutes. |
| Pricing | Official | Official list prices, or a custom profile (below). |
| Claude config folder | empty | A leading ~ expands to your home directory. Empty means `CLAUDE_CONFIG_DIR`, else `~/.claude`. `projects/` inside it is scanned, including subagent folders. |
| Polling interval (seconds) | 10 | 2 to 3600. Backup for `fs.watch`. |
| Keep per-request history (days) | 90 | Minimum 31. Whole UTC days older than this are folded into daily totals (cost, request count, processed tokens) and the individual requests are dropped. |
| Time zone | system | IANA name, for example `Asia/Ho_Chi_Minh`. Affects "today" and displayed times. An invalid name falls back to the system zone and is reported as a problem. |

Invalid setting values fall back to their defaults and are listed as problems in the dashboard diagnostics.

**Notifications.** Thresholds default to 80, 90 and 100 % and are edited in the dashboard Settings tab (up to 10 whole numbers from 1 to 500). Each threshold fires once per window: per session window, per calendar day, and for the rolling scopes (rolling window, 7 days) it re-arms after spend drops 5 points below the threshold. If several thresholds are crossed in one pass, only the highest is reported. Alerts apply to the window, daily and 7-day budgets that are enabled. Notifications are local estimates and say that provider quotas are not affected.

**Third-party 5-hour reset alignment.** "Align Budget Reset" closes the current local session through the reset millisecond. The next tracked request after that millisecond starts a new one. It changes local accounting only; it does not touch any provider quota. In rolling mode it does nothing.

## Custom provider pricing

Set Pricing to Custom, then save a profile JSON in the dashboard Settings tab:

```json
{
  "name": "gateway",
  "multiplier": 1,
  "models": {
    "claude-sonnet-5-5": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite5m": 2.5, "cacheWrite1h": 4 }
  }
}
```

- Rates are USD per million tokens, with 0.001 precision (up to 10000). `multiplier` is above 0 up to 100, 0.001 precision. All five rates are required for each listed model.
- Listed models use these rates. Unlisted eligible models use official list prices times `multiplier`. The multiplier is also applied to the token cost of listed models. Web search is never multiplied.
- Listed custom models are priced at their standard rates only: no long-prompt tier, no fast mode (a fast-mode request is marked incomplete).
- If Pricing is Custom but no profile is saved, official prices are used and a problem is shown.
- Model aliases (JSON object, also in the dashboard Settings tab) map a gateway model id to a known Claude id, for example `{ "my-sonnet": "claude-sonnet-5-5" }`. A model that is neither official, listed in the profile, nor aliased is never guessed: it is excluded from totals and counted as unknown-model.
- The config can also hold a list of project names to exclude (matched case-insensitively against the last folder name of the working directory).

## Commands

| Command | What it does |
| --- | --- |
| Open Dashboard | Shows a notification with the current 5h and 7d text. It cannot open the panel; use Orca's sidebar. |
| Refresh Usage | Scans transcripts now and shows the summary. |
| Open Settings | Only returns text pointing to Settings → Plugins → Claude API Budget and the dashboard Settings tab. It does not open anything. |
| Change Status Bar Mode | Cycles Detailed, Compact, Remaining and saves the setting. |
| Rebuild Usage History | Reads every transcript still on disk again from the start and reports the stored request count. Merging makes this safe to repeat. |
| Export Usage | Only returns instructions: Orca saves files only from a panel button, so use the dashboard Export → Prepare → Save. |
| Align Budget Reset | See above. |

## Dashboard

A panel opened from Orca's sidebar. It shows the current window, today, 7 days, breakdowns, a daily chart (USD and million tokens), diagnostics, usage export (JSON or CSV), and the Settings tab for thresholds, aliases and custom pricing. It refreshes when the worker announces changes. The panel calls Orca's files.saveAs directly when you press Save CSV or Save JSON.

The Save dialog accepts up to 64 MiB. Prepare export pins a snapshot of retained records and prices for up to ten minutes. Pages exclude projects by case-insensitive folder name. Starting another export or switching folders invalidates unfinished paging. Prepare again if it expires.

## Pricing

Official list prices in USD per million tokens, from `src/core/pricing/rates.ts`, verified 2026-12-21 against https://platform.claude.com/docs/en/about-claude/pricing.

| Model id | Input | Cache write 5m | Cache write 1h | Cache read | Output | Fast mode (input / output) |
| --- | --- | --- | --- | --- | --- | --- |
| `claude-fable-5-2` | 8 | 10 | 16 | 0.2 | 40 | 16 / 80 |
| `claude-fable-5-1` | 10 | 12.5 | 20 | 0.25 | 50 | n/a |
| `claude-opus-5-5` | 4 | 5 | 8 | 0.2 | 20 | 8 / 40 |
| `claude-sonnet-5-5` | 2 | 2.5 | 4 | 0.1 | 10 | n/a |
| `claude-haiku-5-5` | 0.1 | 0.125 | 0.2 | 0.01 | 0.5 | n/a |
| `claude-haiku-5-5`, prompt above 100,000 tokens | 0.5 | 0.625 | 1 | 0.05 | 2.5 | n/a |

Rules:

- Prompt tokens = input + cache write + cache read. Haiku 5.5 switches to the higher tier for the whole request when prompt tokens exceed 100,000.
- Thinking tokens are part of output and are never charged twice.
- 5-minute and 1-hour cache writes are priced separately.
- US-only inference (`inference_geo` = `us`) is multiplied by 1.1. A missing or `global` geo is priced as global.
- Fast mode is priced only for models with a verified fast price and only when the request has no cache tokens.
- Web search costs $10 per 1,000 searches. Web fetch has no extra charge.
- Money is computed in integer nano-USD and rounded only for display.

Anything unverified makes the request **incomplete**, and an incomplete request is kept out of all totals instead of being guessed: any geo other than missing, `global` or `us`; any service tier other than missing or `standard`; any speed other than missing, `standard`, or a priced `fast`; fast mode with cache tokens; cache writes without TTL detail; cache detail that does not add up to the cache write total; missing input, output or cache-read counts; a non-null `fallback_credit`. Models with no known price are **excluded** (unknown-model). Both counts appear in the tooltip and dashboard, and both raise the status bar tone to at least `warning`. Lines with model `<synthetic>`, API error messages, or no usable id or timestamp are skipped.

## Known limitations

- Orca has no API to open a panel from a command, so clicking the status bar shows a notification only.
- No popover and no progress bar (Orca has none); the tooltip carries the detail.
- Orca exposes no per-request usage, so everything comes from Claude Code transcripts.
- No SSE ingestion, no Claude Code status-line integration, no provider-billed cost mode, no context-window capacity or Models API lookup.
- Window and day boundaries follow the plugin's own accounting, not any provider reset.
- Only Claude Code transcripts are read; usage from other tools is not seen.

## Troubleshooting

- "Claude Code logs not found in ...": the `projects` folder does not exist. Set "Claude config folder", or check `CLAUDE_CONFIG_DIR`.
- "No permission to read ...": the OS denied access to the folder, or the worker access was not approved. Re-approve the plugin and check folder permissions.
- "Tracking is turned off in settings": enable Automatic tracking.
- Numbers look low after changing the config folder: checkpoints are per folder, and the new folder is read from the start; previously stored requests stay in their own profile. Return to that folder to see them again.
- Open the dashboard Diagnostics tab for scan status, counts and skipped-line reasons, and read the worker log with `orca plugin logs local.qfa-claude-api-budget`.

## Development

```
npm run typecheck
npm test                  # orca plugin test .
npm run package
npm run validate:package
npm run verify            # all of the above
```

Tests use synthetic fixtures only. Tests that use Orca's mock host are not live tests. See `ARCHITECTURE.md` and `CHANGELOG.md`.

## License

MIT. Author: Trương Quang Phát.
