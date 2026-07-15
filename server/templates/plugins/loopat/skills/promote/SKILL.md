---
description: Promote this loop's context into shared consensus — the ② edge of docs/context-flow.md. Use when work in a context worktree (notes / knowledge / personal / a repo workdir) is worth sharing, or when the user says promote / share this / publish / sync up / 发布 / 同步 / 合并上去. For notes/personal you merge the latest and push to trunk; for knowledge you commit and stop (the proposal is reviewed & merged in the Context UI); for repos follow the team's PR flow. You resolve any conflict three-way yourself — that is the point: the loop's own AI resolves conflicts, nothing else does.
---

# promote — share a loop's context

Promote moves what's worth keeping from this loop into the shared trunk. It is
**deliberate** — do it when the work is genuinely worth sharing, not on every
turn. You run plain git; if the merge conflicts, you resolve it yourself (you
are the merge agent — no other agent, no script).

## Detecting trunk

The trunk branch name varies across worktrees (`main`, `master`, etc.). Derive
it at the **start of every shell block** — it does not persist across separate
Bash invocations:

```sh
TRUNK=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null \
        | sed 's|refs/remotes/origin/||')
: "${TRUNK:=$(git remote show origin 2>/dev/null | awk '/HEAD branch/{print $NF}')}"
: "${TRUNK:=main}"
```

The three-tier fallback covers: normal clones (symref), bare mirrors/solo repos
without a symref (network query), and fully offline repos (hardcoded `main`).

## Steps

`cd` into the worktree you want to promote — `/loopat/context/notes`,
`/loopat/context/knowledge`, `/loopat/context/personal`, or a repo workdir —
then capture your work and merge the latest consensus:

```sh
TRUNK=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||')
: "${TRUNK:=$(git remote show origin 2>/dev/null | awk '/HEAD branch/{print $NF}')}"
: "${TRUNK:=main}"
git add -A && git commit -m "<what you're sharing>"
git fetch origin
git merge origin/$TRUNK
```

**If the merge conflicts**, resolve it now, here:
- Edit each conflicted file; reconcile the `<<<<<<< ======= >>>>>>>` markers by
  **keeping both sides' meaning** — this is notes/knowledge, so merge the
  information, don't drop a side.
- `git add` the resolved files, then `git commit` to finish the merge.
- (`git merge --abort` backs out cleanly.)

Then land it — how depends on the layer:

```sh
TRUNK=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||')
: "${TRUNK:=$(git remote show origin 2>/dev/null | awk '/HEAD branch/{print $NF}')}"
: "${TRUNK:=main}"

# ungated — notes · personal — straight into trunk:
git push origin HEAD:$TRUNK

# gated — knowledge — commit and STOP. Do NOT push anywhere:
# your commits wait on this loop's local `loop/<id>` ref as a PROPOSAL;
# the driver reviews & merges them in the Context UI.

# repos — follow the team's flow for that repo (PR, or direct push):
git push origin HEAD
gh pr create --base "$TRUNK" --head "$(git symbolic-ref --short HEAD)" --fill
```

If `git push` is **rejected** (`non-fast-forward` — trunk moved while you
worked), re-run the merge block above (re-derive `$TRUNK`, merge, push). It
converges.

## Rules

- Always **merge, never rebase** — both parents survive, so a bad merge is
  revertible.
- Resolve conflicts **here, yourself** — never hand off to another agent.
- `notes` / `personal` push straight to trunk. `knowledge` is gated: commit
  and stop — never push knowledge trunk; the proposal is reviewed in the
  Context UI. Repos follow the team's flow (PR or direct push).
- Trunk is detected at runtime (not hardcoded). Derive it in every shell block
  using the three-tier fallback above.
- Solo works the same: `origin` is just a loopat-hosted local repo — same commands.
