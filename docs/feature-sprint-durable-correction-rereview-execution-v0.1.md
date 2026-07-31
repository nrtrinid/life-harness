# Durable Feature Sprint correction and rereview v0.1

This slice completes one bounded durable correction cycle after an automatically
imported `needs_changes` review verdict:

```text
launch_correction
→ correction response
→ save_correction_proof
→ targeted launch_review
→ import rereview verdict
→ stop
```

It extends the existing Next Legal Action kernel, durable execution attempts,
runner history, runner attempt journal, and ingestion state port. It does not
introduce another workflow engine or ownership model.

## Durable correction ownership

Shared worker orchestration accepts `launch_correction`. Before transport it
persists the exact legal action and pre-launch revision, plan/card/task/step/spec
ownership, purpose `correction`, canonical correction cycle, owning review
attempt, deterministic `reviewCycleHandoffId`, applied kernel transition,
persisted `reviewCycleHandoff`, history link, and running state.

The correction packet is built after the kernel transition from the persisted
handoff snapshot. It never reads a textarea, recent history row, ambient step,
or latest review attempt.

## Correction result and proof ingestion

`createFeatureSprintCorrectionProofIngestion({ state, now?, audit? })` selects
an exact `planId + attemptId`. Automatic ingestion requires a successful
structured runner envelope, exact compatible history, exact correction binding,
and one `feature-correction-result` fence.

The fence records findings addressed and unresolved findings, changed files,
verification commands/results, plan/task/step/spec/cycle/attempt ownership, the
prior review attempt, and the handoff identity. Durable runner metadata must
corroborate it.

The service applies `save_correction_proof` through the existing kernel and
reconciles the exact attempt. Equivalent persisted replay is a complete no-op.

## Targeted rereview

A legal post-correction `launch_review` becomes a targeted rereview only when
authoritative state contains a correction cycle, exact correction proof sourced
from a durable correction attempt, and compatible review-cycle lineage. The
caller cannot select initial review versus rereview.

Shared orchestration selects `buildFeatureStepRereviewHandoffPacket`, binds
purpose `rereview`, and requires the structured verdict to echo exact correction
lineage. Initial review continues using the generic review packet.

Rereview verdict ingestion reuses automatic review-verdict ingestion. The new
rereview attempt becomes `importedReviewAttemptId`; a second `needs_changes`
therefore makes that rereview—not the initial review—the next correction owner.

## Bounded UI composition

Card Detail keeps worker and reviewer output visible for audit. After an initial
automatically imported `needs_changes`, it delegates correction, proof
ingestion, targeted rereview, and verdict import to the shared bounded-loop
controller:

- `accepted` exposes the accepted Next Legal Action;
- later `needs_changes` repeats only while the authoritative correction budget permits;
- `blocked` exposes the existing human hold.

Manual handoff copy, output save/normalize, Review Import, and Check status
remain recovery controls.

See [bounded review-correction loop](feature-sprint-bounded-review-correction-loop-v0.1.md)
for multi-cycle, restart, nonconvergence, and duplicate-invocation behavior.

## Recovery and acceptance coverage

Recovery uses exact `planId + attemptId` status lookup and never relaunches.
Successful correction recovery routes to correction-proof ingestion; review
recovery routes to verdict ingestion.

Headless persisted-state tests cover accepted rereview, repeated
`needs_changes`, correction transport-loss restart recovery, exact lineage,
attempt/history counts, and replay equality. Playwright dogfood covers the Card
Detail bounded composition with mock envelopes.

## Next milestone

Validate the actual local worker through
`local-worker-capability-gate-v0.1` with the currently reliable OpenVINO 8B
model before further Sprint Builder control-plane expansion.
