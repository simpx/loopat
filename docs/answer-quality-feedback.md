# Answer-quality feedback integration

Loopat exposes an internal contract for quality systems to pull team-wide
diagnostic conversations and trigger reviewed distillation jobs. It is separate
from user-scoped Loop API tokens and is not tied to one feedback product.

These endpoints do not implement application-level authentication. Deploy them
only on an internal network or behind gateway access control; do not expose them
directly to the public internet.

Active endpoints below `/api/integrations/answer-quality`:

- `GET /loops?limit=100&after=<cursor>&created_after=<ISO timestamp>&created_before=<ISO timestamp>`
  lists team loops in reverse creation order. The optional timestamps form a
  half-open incremental window: `created_after <= created_at < created_before`.
- `GET /latency/daily?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD` returns up to
  31 Asia/Shanghai natural days of aggregate turn TTFT and TTLT. Each day
  contains average, P50, P95 and independent valid-sample counts; raw events
  and prompts are not returned.
- `GET /latency/slow-turns?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&metric=ttlt&limit=5`
  returns at most 20 slow Turn identifiers and their aggregate tool timings for
  internal investigation. The range is capped at 7 days and excludes prompts,
  tool results and raw event details.
- `POST /loops/:id/distill` creates an idempotent confirmed or corrective
  distill child loop from a human-reviewed result.
- `GET /distill/:requestId` returns the distill child loop and execution status.

Disabled endpoints — the conversation-read side of this contract is closed. All
three routes are commented out in `server/src/answer-quality-integration.ts` and
now answer 404:

- `GET /turns` listed individual turns in a time window. One week of api-stats:
  94 of its 114 calls crossed the 1s slow threshold, which was 94 of the 100
  slow requests logged server-wide. For every turn in the page it read that
  loop's whole `messages.jsonl` and pulled the loop's full event trace.
- `GET /loops/:id/turns/:turnId` returned one question with its own sanitized
  evidence history. It was cheap (51 calls that week, none slow) and is off by
  decision, together with the other two.
- `GET /loops/:id` returned a loop's entire sanitized history in one response,
  so its cost grew with conversation length.

Before any of them is restored: in the turn views the history was only ever
consumed by `execution_status`, and `turnView` falls back to it only when
`turn.ok` is null, so the read is discarded on normal turns. Make the history
lazy first, then the read side can come back at bounded cost.

The calling quality system is the system of record for reviews, corrections
and distill job tracking. Loopat does not store feedback tables or files. It only
keeps the ordinary distill child loop, its execution history and the gated
knowledge proposal. Corrective distill requires a reviewed investigation path
and conclusion. No distill job may merge or push the knowledge main branch
without human review.
