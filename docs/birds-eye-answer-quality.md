# Birds Eye answer-quality integration

Loopat exposes an internal, service-authenticated contract for Birds Eye to
pull team-wide diagnostic conversations and trigger reviewed distillation jobs.
It is separate from user-scoped Loop API tokens.

Set the same high-entropy secret in both services:

```bash
# Loopat
LOOPAT_BIRDS_EYE_TOKEN=...
```

Endpoints are mounted below `/api/integrations/birds-eye/answer-quality`:

- `GET /loops?limit=100&after=<cursor>&created_after=<ISO timestamp>` lists
  team loops in reverse creation order.
- `GET /loops/:id` returns persisted user/assistant/tool history with system
  events and private thinking removed.
- `POST /loops/:id/distill` creates an idempotent confirmed or corrective
  distill child loop from a human-reviewed result.
- `GET /distill/:requestId` returns the distill child loop and execution status.

Birds Eye is the system of record for reviews, corrections and distill job
tracking. Loopat does not store a feedback table or feedback files. It only
keeps the ordinary distill child loop, its execution history and the gated
knowledge proposal. Corrective distill requires a reviewed investigation path
and conclusion. No distill job may merge or push the knowledge main branch
without human review.
