# Answer-quality feedback integration

Loopat exposes an internal contract for quality systems to pull team-wide
diagnostic conversations and trigger reviewed distillation jobs. It is separate
from user-scoped Loop API tokens and is not tied to one feedback product.

These endpoints do not implement application-level authentication. Deploy them
only on an internal network or behind gateway access control; do not expose them
directly to the public internet.

Endpoints are mounted below `/api/integrations/answer-quality`:

- `GET /loops?limit=100&after=<cursor>&created_after=<ISO timestamp>&created_before=<ISO timestamp>`
  lists team loops in reverse creation order. The optional timestamps form a
  half-open incremental window: `created_after <= created_at < created_before`.
- `GET /turns?created_after=<ISO timestamp>&created_before=<ISO timestamp>&limit=100&after=<cursor>`
  lists individual turns in the window, so a reused loop is reviewed question by
  question instead of as one transcript.
- `GET /loops/:id/turns/:turnId` returns one question with its own sanitized
  evidence history (system events and private thinking removed).
- `GET /loops/:id` is **disabled**. It returned a loop's entire sanitized
  history in one response, which made it the slowest endpoint here, so the route
  is commented out in `server/src/answer-quality-integration.ts` and now
  answers 404. Use `GET /turns` plus `GET /loops/:id/turns/:turnId` instead.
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

The calling quality system is the system of record for reviews, corrections
and distill job tracking. Loopat does not store feedback tables or files. It only
keeps the ordinary distill child loop, its execution history and the gated
knowledge proposal. Corrective distill requires a reviewed investigation path
and conclusion. No distill job may merge or push the knowledge main branch
without human review.
