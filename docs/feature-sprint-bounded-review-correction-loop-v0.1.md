# Bounded Feature Sprint review-correction loop v0.1

This slice coordinates the already-durable correction and targeted-rereview
primitives until the review subgraph reaches an explicit terminal state:

```text
needs_changes
→ launch_correction
→ ingest exact correction proof
→ targeted launch_review
→ ingest exact rereview verdict
→ repeat only when the kernel still permits correction
```

It is a re-entrant coordinator over authoritative persisted state, not another
workflow engine.

## Entry and allowed actions

`createFeatureSprintBoundedReviewCorrectionLoop(...)` is platform-neutral and
can be composed with browser-backed or file-backed state ports. Every
transition reloads state, recalculates Next Legal Action, validates exact
plan/task/step/spec/cycle ownership, and invokes one existing durable service.

The controller executes only:

- `launch_correction`;
- post-correction `launch_review` whose persisted proof and handoff identify it
  as a targeted rereview.

Initial implementation, initial review, material revision, `advance_task`, task
or sprint completion, Git, deployment, and arbitrary legal actions are never
executed by this controller.

## Budget, lineage, and safety

The correction limit is resolved from the existing task override, then step
override, then plan autonomy policy. Persisted correction-cycle lineage remains
the only cycle counter. Each later `needs_changes` import installs that exact
rereview attempt as `importedReviewAttemptId`; history recency never chooses an
owner.

Each invocation also has a defensive transition guard derived from remaining
budget and expected durable operations. This guard is internal loop protection,
not a second product limit.

## Terminal outcomes

Typed results distinguish accepted, retry-limit, blocked/human-hold,
nonconverging, not-applicable, cancellation, ambiguous/recovery-required,
ingestion/persistence conflicts, ownership/handoff/cycle conflicts, launch
failures, and the defensive guard. Accepted state is reported but its
`advance_task` action is left for the user or a separately authorized operator.

Equivalent unresolved finding sets are detected from the exact imported review
lineage. The v1 fingerprint parses the structured review verdict, normalizes
Unicode, case, whitespace, list order, and harmless punctuation, then hashes
the semantic verdict, next prompt, and follow-ups. Cycle numbers, timestamps,
and execution ownership are excluded. The conservative threshold is the
current verdict plus two equivalent consecutive predecessors. The exact stop,
fingerprint, and three review attempt IDs are persisted so restart and replay
cannot reset detection.

## Restart, ambiguity, and concurrency

Claimed or launching attempts resume by exact attempt ID without creating a
second attempt. Running or ambiguous attempts use exact status recovery and
return control after one recovery step; the controller never busy-polls or
blindly relaunches. Response-received correction and rereview attempts resume
at their existing ingestion services. Durable correction proof resumes at
targeted rereview, and an imported later `needs_changes` verdict resumes at the
next legal correction.

Existing conditional state mutation and claim-before-transport guards protect
duplicate invocations. A race can produce at most one exact attempt, history
row, and provider spawn for an action; the losing invocation receives a typed
conflict/recovery result. Terminal accepted, retry-limit, blocked, and
nonconverging replays do not mutate state or refresh timestamps.

## UI, headless acceptance, and recovery

Card Detail now delegates automatic correction/rereview composition to the
shared controller and keeps correction/reviewer outputs visible for audit. It
shows the current terminal or recovery outcome and never advances the task.
Manual status, resume-apply, abandon, packet-copy, proof, and verdict controls
remain available when their existing state conditions apply.

File-backed acceptance covers two-cycle convergence, retry-limit enforcement,
semantic nonconvergence, blocked verdicts, restart recovery, exact spawn
counts, later-cycle ownership, and racing invocations. Browser dogfood uses
only mock runner responses.

## Explicit exclusions and next milestone

This slice does not add a full slice operator, general lease or scheduler,
general autonomy policy, Git/deployment automation, automatic task advancement,
or local-model benchmarking.

The next milestone should be `local-worker-capability-gate-v0.1`: validate the
actual local worker with the currently reliable OpenVINO 8B model before any
further Sprint Builder control-plane expansion.
