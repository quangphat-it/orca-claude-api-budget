# Changelog

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - unreleased

### Added

- Per-profile storage and home directory expansion for a leading ~ in the Claude config folder.
- Rolling intervals use (now - duration, now]. Repricing updates stored session anchors.
- The dashboard pins exports for up to ten minutes, pages by byte size, excludes configured projects and saves through files.saveAs.
- Checked storage entries, replay-safe daily archives and protected package destinations.

- Worker that reads Claude Code transcripts (`projects/**/*.jsonl`, `CLAUDE_CONFIG_DIR`, or a configured folder) read-only, with `fs.watch` plus polling.
- Incremental tail reader with checkpoints (offset, size, mtime, inode, head hash); handles partial lines, truncation and rotation.
- Global dedup by `<profileId>:<message.id>` with a commutative, idempotent per-field maximum merge.
- Pricing engine in integer nano-USD: official table verified 2026-12-21, Haiku long-prompt tier, 5m/1h cache writes, US-only x1.1, fast mode for verified models, web search. Unverifiable requests are marked incomplete and excluded from totals; unknown models are excluded.
- Optional custom provider pricing profile, model aliases and a project exclusion list.
- Session budget windows (default) with persisted anchors, and a rolling option.
- Two status bar items (5h and 7d) with Detailed, Compact and Remaining modes, tones, and a tooltip; every money figure marked `~`.
- Threshold notifications (default 80/90/100 %), once per window, with re-arm for rolling scopes; optional new-session notice.
- Daily and 7-day budgets (off by default).
- Persistent storage with retention (minimum 31 days) and crash-safe write order.
- Seven commands: Open Dashboard, Refresh Usage, Open Settings, Change Status Bar Mode, Rebuild Usage History, Export Usage, Align Budget Reset.
- Dashboard panel and usage export (see `src/panel/dashboard.tsx` for current scope).
- Packaging scripts producing `dist/plugin/` and a validation step.
- Automated tests with synthetic fixtures, including a mock-host run of the worker. Not yet verified in a live Orca.

### Deferred to 0.2

- Fixed-schedule budget window.
- Advanced charts and filters (0.1.0 has only a daily USD and million-token chart).
- Per-workspace mapping.
- Forecast alerts.

### Not planned for 0.1.0

- SSE ingestion.
- Claude Code status-line integration.
- Models API and context-window capacity.
- Actual-provider-cost mode.
- Miniature progress bar.
- Popover.
