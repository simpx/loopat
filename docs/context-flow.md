---
title: context flow — the loopat working model
tags: [loopat, context, git, flow, workflow]
status: living doc
---

# context flow

> **A loop is a git worktree; the shared context is its `main`. Each loop
> *pulls* the consensus it starts from, and *promotes* the work worth sharing
> back into it — its own AI resolving any conflict along the way.** If you know
> `git`, you already know the model.

<p align="center">
  <img src="context-flow.svg" alt="loops exchange context with remotes over two edges: pull and promote" width="100%">
</p>

Context accumulates in many places at once — working notes, distilled knowledge,
personal memory, code. Loopat keeps each in a plain git repo and lets a loop
work directly against it: pull what you start from, promote what's worth sharing.
The loop, with its AI, is the only moving part.

This is the **horizontal** companion to [`architecture.md`](architecture.md),
which covers the **vertical** axis — *distillation*, how context condenses upward
(`workdir → notes → knowledge`). Distillation promotes *across layers*; flow
aligns *one layer across places*.

---

## Mental model in one line

A **loop is a local directory** — a bundle of git **worktrees**, each tracking
its own remote over two edges:

| Edge | Direction | Driven by | When |
|---|---|---|---|
| **① pull** | remote → loop | the runtime | once, at loop creation |
| **② promote** | loop → remote | the loop (its AI, or you in the UI) | when work is worth sharing |

---

## The two edges

### ① pull — start from consensus

At creation the loop opens its worktree from `origin/main`:

```sh
git fetch origin
git worktree add loops/<id>/context/notes -b loop/<id> origin/main
```

After that the loop is **isolated** — it does not keep pulling until it
promotes (which folds in everyone's latest). So "fresh" is guaranteed at the
creation instant, by design; pulling mid-loop is always possible by hand, it
just isn't automatic.

### ② promote — share what's worth keeping

Promoting is not a plain push: to land on `main` you first reconcile with
where `main` is now. So promote **inherently absorbs everyone else's latest** —
that's the one moment a loop takes in others' work, and it's by design.

```sh
git fetch origin
git merge origin/main       # conflicts → the loop's AI resolves them
git push origin HEAD:main   # ungated: straight into consensus
```

Promote is **deliberate** — the loop's AI decides *when* work is worth sharing,
not every turn. When a context is **gated**, promote stops short of `main`
instead (see [Gates](#gates-protect-the-promote-edge-not-the-mount)):

```sh
git commit                  # gated: the work WAITS on the local loop/<id> ref
                            # review & merge folds it into main — see Gates
```

---

## Gates protect the promote edge, not the mount

> **Real authorization is always the key.** The ssh key / git platform decides
> who may write an origin — loopat never invents a second permission layer on
> top. A *gate* is a guardrail against an AI landing unreviewed work on a
> curated layer — and a guardrail belongs on the edge where the damage would
> happen: **② promote**, not ① pull.

So a gated context (knowledge by default) works like this:

- **The worktree is always rw.** A loop may read and write any of its context
  worktrees freely — a dirty worktree is private and dies with the loop, so
  blocking the AI's hand at the mount protects nothing and only fights the
  driver who *does* hold the key. (No `ro` mounts, no `knowledge_rw` flag, no
  privileged loop kinds.)
- **The gate's one invariant: `main` is untouched.** A gated promote commits
  onto the loop's local `loop/<id>` ref and stops. The branch ref lives in the
  user's main clone, so the proposal survives the loop itself.
- **Where the proposal waits depends on who reviews it:**
  - *Self-review (solo — the default):* it stays **local**. The UI lists
    pending proposal branches, shows the diff, and **review & merge** runs an
    ordinary UI loop — `fetch → merge → push origin HEAD:main` with **your**
    key. Origin stays clean; no branch pollution; no platform API needed.
  - *Cross-review (another user / another server):* origin is the only shared
    medium, so the proposal travels — `git push origin HEAD:loop/<id>`, and
    where the platform supports it, a PR/MR via the integration. Platform
    branch protection is then the real lock, for everyone including you.
- **Enforcement is layered, strongest available wins:** platform branch
  protection → server-side hook (self-hosted bare) → prompt convention. The
  prompt layer is part of the contract: every loop's composed CLAUDE.md states,
  per context layer, what promote means there — for knowledge: *"curated layer;
  commit your distillation and stop; never push `main` directly."*
- **Distill is a workflow, not a permission.** The distill button opens a loop
  whose CLAUDE.md carries the distill instructions and a snapshot of the
  source — what makes it special is its prompt, not its mounts.

> *Status: self-review implemented — worktrees are rw everywhere, proposals
> wait on `loop/<id>`, and the Context UI's knowledge sidebar carries local
> review & merge (`/api/knowledge/proposals`). Cross-review (pushing a proposal
> to `origin/loop/<id>` and opening a PR/MR via the platform integration) is
> not yet wired — see the cross-review work in the phase-2 tracker.*

---

## Every context operation is a loop — even the settings UI

> **`origin` is the source of truth. Pull from it, work locally, merge back —
> origin always wins.**

A loop is just **a checkout of `origin/main` + a worker**. Almost always the
worker is an AI in a sandbox. **The settings UI is the one loop without an AI:**
opening it pulls your personal context, you edit, it pushes back — the same two
edges. Nothing reaches a remote except through a loop, AI-driven or not.

The only thing that differs by loop is **who resolves a conflict**:

- **AI loop** (the common case) — the loop's AI three-way-merges onto `main`;
  resolved in-loop, invisible to others until it lands.
- **UI loop** (no AI) — fast-forward only; a conflict it can't rebase away is
  *held back and surfaced for you* (see [Conflicts](#conflicts)).

Three consequences:

- **Want to sync? Open a loop** — there is nothing else to run, and it doubles
  as the escape hatch for anything tricky.
- **A device not running a loop simply isn't current**; the next loop's ① pull
  catches it up.
- **Going solo → team is itself a promote** — attach a remote, open a loop, and
  it does `fetch → merge → push`. No migration step.

The "loop" generalizes past settings: **any no-AI editing session is a UI loop**
— one browser tab editing notes is a worktree like any other. So **multi-user on
one server and multi-user across servers are the same thing**: every session is
an independent worktree converging on `origin`, whether two tabs share one
server's object store or sit on machines apart. A server is never
authoritative — it's a disposable replica of `origin` plus a gateway. It may run
a **local change feed** (push a just-landed commit to its own tabs so they skip
the poll), but that's a best-effort shortcut carrying only what's already in
git — correctness always rests on `origin`.

---

## A loop is a worktree, not a pushed branch

`loop/<id>` is a **worktree-local ref** (git worktrees must sit on some ref) —
the git carrier of "a loop is a directory," not a unit of sync:

- **ungated** (notes · personal) — promote pushes `HEAD:main` and leaves no
  branch behind; the ref dies with the loop.
- **gated** (knowledge · repos) — the work waits on the ref for review & merge;
  it reaches origin (as a pushed branch / PR source) only when someone else
  must see it (see [Gates](#gates-protect-the-promote-edge-not-the-mount)).

Many loops on a device share one object store via worktrees — N loops are N
checkouts, not N clones (add `--filter=blob:none` to keep even that lean).

---

## The four kinds of context

Same skeleton everywhere — per-loop worktree, ① pull / ② promote, conflicts
resolved by whoever runs the loop (its AI, or you in the UI loop). They differ
only in **which remote**, **who writes**, and **how**. The **gate is an optional
modifier on promote**, not a fixed trait.

| | **notes** | **knowledge** | **personal** | **repos** |
|---|---|---|---|---|
| **remote** | team origin | team origin | your private remote | each repo's remote |
| **who writes** | any loop | a distill loop | only you | any loop (own `workdir`) |
| **how** | ad-hoc capture | explicit *distill* | ad-hoc | work product |
| **in the loop** | worktree (rw) | worktree (ro to others) | worktree (rw) | worktree (rw) |
| **gate** | default none | add-able | default none | add-able |

- **notes** — anyone records what's worth keeping; merges into consensus freely.
- **knowledge** — only a **distill loop** (its `knowledge` worktree writable)
  reads notes, distills, and promotes. Curated and slow; read-only to all others.
- **personal** — *notes wired to a private remote.* Same shape, just yours.
- **repos** — *notes with a gate, on each repo's remote.* `workdir` is a loop's
  checkout; promote merges its branch back (`workdir → repos`).

The principle: **the more shared and important a layer is, the slower it flows
and the higher its gate.** *Read down, write up — slowly.*

---

## Conflicts

Everything reconciles **toward `origin`**, the source of truth. Inside a loop a
human is never *required* — a graceful chain handles it:

1. **Structure first (no AI, ~99%).** One-file-per-item + index, per-author /
   per-loop directories, append-only surfaces → different writers, different
   files → git auto-merges. This is what keeps everything else cheap at scale.
2. **The loop's AI.** A real same-spot conflict is a three-way merge by the
   loop's AI — always a **merge, never a rebase**, so a bad merge stays
   revertible.
3. **You, if you want.** Open a loop and resolve it together.

Concurrent promotes serialize naturally: git rejects the losing push, that loop
`fetch → merge → push`es again.

**Outside a loop there is no AI to call on**, so a write from the settings UI
(personal config) uses the bluntest rule that cannot go wrong:

- **Fast-forward only.** If the remote hasn't moved, the push just lands.
- **If it moved, rebase the local edit on top.** Different files merge cleanly
  and your change survives untouched — the common case, and invisible to you.
- **Only a real same-spot conflict stops here**, and it is *surfaced, not
  swallowed*: your change is **kept locally and never auto-discarded**, the push
  is held back, and you're told. An unresolved conflict **does not count as
  reaching `origin`.**

Resolving it is then your call — **keep yours** (by hand, or in a loop) or
**take the remote** (drop this edit). Two invariants, both the point: **nothing
lands on the SoT with a conflict buried inside it, and nothing of yours is
dropped without you saying so.**

---

## Solo and team are one mechanism

The remote is **optional**, so it's one model at every scale:

- **solo** — loopat hosts the remote itself: a bare repo per context repo on the
  same machine (`git init --bare`) is the `origin`. The edges run `pull`/`push
  origin` against it — no external git platform, no credentials needed.
- **team** — point `origin` at a remote git host instead; the same edges run,
  with everyone converging on it.

*Works solo, scales to teams* — at the context layer, not two systems but one.

---

## Where to look next

- [`architecture.md`](architecture.md) — distillation, read/write paths, sandbox
  & vault model.
- [`composition.md`](composition.md) — how `.claude/` config tiers compose into
  a loop.
- [`context-flow.svg`](context-flow.svg) — the diagram on its own.
