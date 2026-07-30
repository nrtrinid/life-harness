# Feature Sprint automatic implementation-proof ingestion v0.1

## Purpose

Kernel-managed durable implementation runs now become review-ready without a
manual copy/save/normalize sequence:

```text
successful exact implementation attempt
→ validate owned response + linked history
→ build proof from structured runner evidence
→ apply save_implementation_proof through the kernel
→ reconcile the same attempt
→ recalculate Next Legal Action as launch_review
```

The shared, platform-neutral entry point is:

```ts
createFeatureSprintImplementationProofIngestion({ state, now, audit })
  .ingest({ planId, attemptId, expectedActionId?, expectedStateRevision? })
```

It uses the same `FeatureSprintOrchestrationStatePort` as worker orchestration,
so the browser UI and the file-backed headless session share one persisted
transition. The service has no React, browser-storage, textarea, or filesystem
dependency.

## Exact ownership and evidence

Ingestion always selects `planId + attemptId`; it never guesses from a latest
attempt, runner-history row, current step, or textarea. The attempt must be a
successful `response_received` implementation launch with an applied
`launch_implementation` action and compatible plan, card, task, linked step,
phase, implementation profile, frozen clarified-spec revision, runner identity,
execution context, and exact `historyRunId`.

Automatic proof requires the existing structured durable runner envelope:

- usable successful output;
- non-empty changed-file evidence;
- non-empty verification-command results;
- exact compatible succeeded history, including stored output and git metadata.

Generic prose, missing evidence, review runs, correction attempts, failed or
ambiguous attempts, and ownership conflicts fail closed. Verification failures
remain failures; the importer does not invent passing tests.

## Kernel transition and idempotence

Immediately before mutation the service reloads authoritative state and requires
the current Next Legal Action to be `save_implementation_proof`. Optional action
ID and state-revision expectations are checked there. One state-port mutation
then calls the existing `applyFeatureSprintLegalAction` proof transition and
`reconcileFeatureSprintExecutionAttempt` for the exact owner before persistence.

The persisted proof records `sourceAttemptId` and `sourceRunnerRunId` alongside
the normalized worker and runner evidence. Replaying the same attempt after a
reload returns `already_ingested` without another mutation, timestamp, audit
row, state revision, reconciliation, history row, or runner spawn. A different
attempt or materially different proof is a conflict, not an idempotent match.

## UI and recovery

Successful durable implementation launch and exact completed-attempt recovery
invoke the shared importer automatically. Card Detail retains the runner output
for inspection, reports that proof was saved automatically, refreshes from the
authoritative state, and exposes `launch_review`; it does not launch review.

If ingestion fails, the durable response remains attached to the attempt and in
the output field. The UI reports the failure and keeps Save Agent Output and
Normalize for Review as an explicit audit/recovery fallback. Legacy runs retain
their manual behavior. Review output is not sent through implementation-proof
ingestion.

## Headless behavior and remaining work

The file-backed headless state port can call the same service after shared
worker orchestration. The integration test persists a running attempt and
history before runner invocation, ingests the exact successful response, reloads
the file, and verifies proof ownership, reconciled attempt, succeeded history,
`launch_review`, idempotent replay, and one runner spawn.

Automatic review-verdict ingestion is documented in
[its follow-on slice](feature-sprint-automatic-review-verdict-ingestion-v0.1.md).
Durable correction, rereview, autonomy policy, leases, and the
`headless-review-correction-loop-v0.1` remain later work.
