# Feature Sprint worker orchestration extraction v0.1

## Purpose

Extract shared durable launch/recovery orchestration for kernel-managed
`launch_implementation` and `launch_review` so UI and headless operators share
one sequencing path over existing kernel, attempt, history, and runner primitives.

This is an extraction, not a redesign.

## Shared service

`createFeatureSprintWorkerOrchestration({ state, runner, mutex, now, createAttemptId, audit })`

Public operations:

- `launch({ planId, expectedActionId, expectedStateRevision, expectedAction, runnerAgent })`
- `recover({ planId, attemptId })`

Callers cannot pass arbitrary packet Markdown, attempt objects, bindings, or
task/step identity. The service derives identity from freshly validated
authoritative state.

## State port

`FeatureSprintOrchestrationStatePort`:

- `read()` → authoritative `LifeHarnessData` clone
- `mutate(operation)` → synchronous persist; success means the returned state is authoritative

### UI adapter

`createFeatureSprintUiOrchestrationStatePort` (browser-safe):

```text
clone → mutate → persistSync → only then commit stateRef / dispatch / latest pointer
```

Persistence failure leaves memory pointers unchanged.

### Headless adapter

`createFeatureSprintHeadlessOrchestrationStatePort` adapts
`FeatureSprintHeadlessSession`. Lives under `services/` so Node filesystem code
stays out of browser bundles. Mutations execute inside the session callback so
the session-supplied defensive snapshot is authoritative and generic mutation
values survive the callback boundary.

State-port failures are normalized at the orchestration stage that failed while
retaining a lower-level `statePortCode` for stale snapshots, persistence
failure, callback exceptions, or unavailable state.

## Durable launch sequence

```text
1. acquire mutex
2. validate + claim (persisted)
3. kernel apply + launching (persisted together)
4. build action-specific packet from post-apply state
5. create history + link historyRunId + mark running (persisted together)
6. runner POST with exact attemptId + binding
7. attach response (preserve recovered success)
8. complete history synchronously
9. stage review output on attempt.stepId when safe
10. release mutex in finally
```

No runner POST happens before running + exact `historyRunId` linkage are persisted.
The link is accepted only when the exact history row exists and is compatible
with the durable attempt ownership fields.

Structured runner rejection remains a persisted failed attempt/history outcome,
but returns `runner_rejected` rather than orchestration success. Transport
ambiguity remains a separate recoverable outcome.

## Recovery

```text
exact local attempt → GET status only → never relaunch
→ identity conflict mutates nothing
→ unknown/interrupted → ambiguous
→ claimed/running → waiting
→ completed/failed → applyRecoveredFeatureSprintRunnerStatus + optional review staging
```

Repeated recovery does not create another attempt, POST, or history row.
Returned attempt identity is validated before every recovery branch. Already
persisted success is preserved from later unknown, interrupted, or
transport-ambiguous degradation. Response/history recovery persists before
review staging; a staging failure returns `review_stage_failed` without losing
the recovered result or spawning another provider.

## UI responsibilities retained

Backroom still owns notices, loading flags, textareas, Import Verdict, Resume,
legacy/non-kernel launches, and runner-health display. Kernel durable
implementation/review launch and Check status delegate to the shared service.
Successful durable implementation launch/recovery now invokes the separate
[automatic implementation-proof ingestion service](feature-sprint-automatic-implementation-proof-ingestion-v0.1.md);
Save Agent Output and Normalize Proof remain recovery controls.
Successful durable review launch/recovery similarly invokes
[automatic review-verdict ingestion](feature-sprint-automatic-review-verdict-ingestion-v0.1.md);
Review Import remains the audit/recovery control.

Durable correction and targeted rereview now extend this same service. Purpose
and correction-cycle lineage are optional additions to the existing attempt
binding. Correction uses the persisted review-cycle snapshot packet; post-proof
review uses the targeted rereview packet. See
[durable correction and rereview](feature-sprint-durable-correction-rereview-execution-v0.1.md).

## Out of scope

- automatic second correction cycle or an unbounded review loop
- autonomy policy
- operator lease / audit
- run-to-terminal loop
- CLI launch command

## Relationship to later operator work

Headless state session + this orchestration extraction are prerequisites for the
single-slice operator. The remaining compare/rename concurrency window and
multi-writer safety still belong to the operator-lease checkpoint.
