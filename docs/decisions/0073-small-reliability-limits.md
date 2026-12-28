# ADR-0073 — Limits that hold: note size, crash retries, AI caps, brief mail, calendar duplicates

Status: proposed (2026-12-28), accepted when the owner merges it. Amends ADR-0052, 0055, 0057 and 0063.

## Decision
- **Note size.** `POST /api/commands` accepts 320 KB. The contract allows a 50,000-character note, but 64 KB refused
  Cyrillic text from about 33,000 characters. Other routes keep 64 KB.
- **Crash retries.** An unexpected exception in a command answers `internal` instead of `upstream-unavailable`. After 10
  of these the queue shows the change as needing attention. Outages are still retried without limit. The effect is
  unknown, so later changes to the same task keep waiting.
- **AI caps.** The daily caps of Ask Jev (50) and Challenge me (5) are counted in the leaderboard's KV namespace, so
  they survive deploys and hold across isolates. KV stores a UTC day and a count, nothing else. Without KV the cap is
  per isolate, as before.
- **Brief mail.** The cron reads at most 10 messages, taken in turn from the three labels. Automated senders are only
  recognised after a read, so an inbox full of them could cost 90 reads against a limit of 50 requests.
- **Calendar duplicates.** Each event carries a SHA-256 of its item key. When an item has no saved link, the Worker
  first looks for such an event, updates it to the requested values and links it.

## Alternatives
- Durable Object for the caps: exact, but its migration blocks the automatic rollback of ADR-0058; rejected.
- Keeping one operation ID per item on the phone: lost on another device, and an edited time would be ignored; rejected.

## Consequences
- KV is eventually consistent, so near-simultaneous calls can pass a few over the cap. A hard limit on spend belongs in
  the provider's console.
- With more than 10 labelled messages, the brief can miss some that it would have shown.
- Events created before this change have no item hash, so they are not found.
