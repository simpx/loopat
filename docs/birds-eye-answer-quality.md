# Birds Eye answer-quality integration

Loopat exposes an internal, service-authenticated contract for Birds Eye to
pull team-wide diagnostic conversations and return reviewed quality labels.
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
- `PUT /loops/:id/feedback` accepts a structured, idempotent review result.

Feedback is stored under
`$LOOPAT_HOME/loops/<loop-id>/quality-feedback/<feedback-id>.json`. It is not
inserted into the live conversation or agent prompt. Optimization jobs should
consume these immutable labels to build evaluator regression sets and propose
versioned skill/prompt changes; they must not train directly on unreviewed AI
labels.
