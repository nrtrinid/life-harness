# Feature Sprint automatic review-verdict ingestion v0.1

## Purpose

Kernel-managed durable reviews now become actionable without a manual
Resume/copy/paste/import sequence:

```text
exact successful review attempt
→ strict feature-review-verdict parse
→ import_review_verdict through the kernel
→ persist importedReviewAttemptId
→ reconcile the exact attempt
→ mark the exact linked history imported
→ recalculate Next Legal Action
```

The shared browser/headless API is:

```ts
createFeatureSprintReviewVerdictIngestion({ state, now?, audit? })
  .ingest({ planId, attemptId, expectedActionId?, expectedStateRevision? })
```

It uses `FeatureSprintOrchestrationStatePort` and has no React, browser storage,
textarea, or filesystem dependency.

## Strict artifact and ownership

Automatic import accepts exactly one valid `feature-review-verdict` JSON fence.
Kernel-managed review packets require the existing verdict fields plus:

- `attemptId`
- `planId`
- `taskId`
- `stepId`
- `clarifiedSpecRevision`

The service matches those fields to the exact `planId + attemptId`, applied
`launch_review` action, card/task/step, review phase/profile, frozen spec,
structured runner response, and exact compatible succeeded history. Generic
prose, multiple fences, unsupported classifications, missing ownership, stale
or conflicting attempts, and mismatched history fail closed. Legacy manual
imports remain backward-compatible with the older omit-ID form.

## Atomic kernel import

One persisted mutation recalculates and requires `import_review_verdict`, calls
the existing `applyFeatureSprintLegalAction` transition with the exact
`reviewAttemptId`, reconciles that attempt, marks only its `historyRunId`
imported, and recalculates Next Legal Action.

The kernel remains responsible for review status, verdict text, plan phase, and
`importedReviewAttemptId`. A `needs_changes` verdict retains its findings live
for the existing `launch_correction` snapshot into `reviewCycleHandoff`.

## Outcomes and idempotence

- `accepted` exposes the existing advance/complete/human-acceptance action.
- `needs_changes` exposes `launch_correction`.

Targeted rereview now reuses this service with exact correction-cycle ownership
(`correctionCycle`, prior review attempt, correction attempt, and handoff
identity). See
[durable correction and rereview](feature-sprint-durable-correction-rereview-execution-v0.1.md).
- `blocked` retains the existing kernel behavior.

No next action is triggered automatically. Equivalent replay after persisted
reload returns `already_ingested` without rewriting verdict fields, timestamps,
state revision, attempt reconciliation, history import, audit, or correction
lineage. Different ownership, classification, or findings is a conflict.

## UI, headless, and remaining work

Successful durable review launch and exact recovery invoke the shared importer.
Reviewer output remains visible for audit. Failure preserves the durable
response and Review Import text and leaves the manual Import Verdict control as
recovery.

File-backed acceptance tests cover both accepted and needs-changes paths from
implementation orchestration through proof, review orchestration, verdict
ingestion, reload, and idempotent replay.

Correction execution and rereview remain manual. They belong to
`durable-correction-rereview-execution-v0.1`, before the later
`headless-review-correction-loop-v0.1`.
