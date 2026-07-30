# Feature Sprint headless state session v0.1

## Why this exists

The Headless Single-Slice Operator needs to load, inspect, mutate, and synchronously persist authoritative `LifeHarnessData` from a Node process without React, Expo, browser `localStorage`, or Card Detail UI handlers.

This slice introduces:

- a **file-backed storage adapter** (`src/storage/fileStorageAdapter.ts`);
- a **headless session module** (`src/state/lifeHarness/featureSprintHeadlessSession.ts`);
- a **read-only inspect CLI** (`npm run feature-sprint:inspect`).

The session itself does **not** launch workers or run the operator loop. Shared
worker orchestration and
[automatic implementation-proof ingestion](feature-sprint-automatic-implementation-proof-ingestion-v0.1.md)
can now be composed over its state-port adapter. Review-verdict ingestion
is also available through the same adapter; correction execution remains manual.

## Explicit state-file requirement

Headless tooling requires an **explicit** `--state-file` path. There is no default location and no automatic export from browser storage.

Typical workflow today:

1. Export Life Harness state from the app (Settings → export) **or** use a test/dogfood fixture.
2. Pass the absolute or resolved path to the CLI or session factory.

Browser `localStorage` behavior is unchanged. The file adapter is Node-only and is not wired into the Expo app.

## Single-writer limitation

Until the operator lease checkpoint lands, the file-backed session is **single-writer only**.

- Do not assume concurrent UI + headless operator safety on the same file.
- The file adapter performs a **conditional compare-before-replace**: immediately before renaming the temp file over the canonical path, it re-reads the canonical file fingerprint and refuses if it differs from the session's expected value. This closes the identified check/rename race gap.
- It does **not** constitute a full multi-process lock. A writer could theoretically change the file between the final comparison and the rename syscall. Full concurrent-writer safety requires the later operator lease/locking checkpoint.
- No claim of power-loss durability beyond the underlying filesystem's rename atomicity.
- If the file changed since load, mutation fails closed with `stale_disk_snapshot` or `stale_before_replace`.
- Reload before retrying after an external write.

## Inspection command

```bash
npm run feature-sprint:inspect -- \
  --plan-id <plan-id> \
  --state-file <path-to-export.json>
```

Read-only: loads, hydrates, finds the exact plan, calculates Next Legal Action via `getNextFeatureSprintLegalAction`, prints deterministic JSON, exits nonzero on failure.

Example success envelope:

```json
{
  "ok": true,
  "planId": "plan-kernel-mock",
  "kernelManaged": true,
  "kernelMode": "kernel_managed",
  "stateRevision": 3,
  "nextLegalAction": {
    "action": "launch_implementation",
    "actionId": "...",
    "stateRevision": 3,
    "requiresHuman": false,
    "reason": "..."
  },
  "openAttempt": null,
  "stateFile": "C:\\path\\to\\state.json"
}
```

## Session API (Node)

```typescript
import { createFeatureSprintHeadlessSession } from "../src/state/lifeHarness/featureSprintHeadlessSession";

const session = createFeatureSprintHeadlessSession({ stateFilePath: "/path/to/state.json" });
await session.load();
session.inspectPlan("plan-id");
await session.mutate((data) => ({ ok: true, state: nextData }));
await session.reload();
```

Mutations use the existing persistence coordinator synchronous flush so a stale debounced autosave cannot overwrite a newer headless write (when a coordinator is shared in-process).

## Defensive cloning

- `read()` returns a `structuredClone` of the authoritative in-memory snapshot. Callers cannot mutate session state by modifying the returned object.
- `mutate()` passes a `structuredClone` working copy to the callback. The authoritative snapshot is only replaced after the returned state is persisted successfully. Rejected or thrown mutations discard the working copy.

## Mutation callback exceptions

If a mutation callback throws, `mutate()` catches the exception and returns a typed `mutation_threw` failure. The authoritative in-memory state and disk remain unchanged. This is distinct from persistence failures and rejection.

## Last known-good state on failed reload

- Initial `load()` failure: session state remains unset.
- `reload()` failure after a prior successful load: the session preserves the last known-good in-memory snapshot and fingerprint. Callers can continue reading the preserved state. However, subsequent mutations will fail closed (`stale_before_replace`) because the disk fingerprint no longer matches, preventing silent overwrite of corrupted or externally-changed files.
- A later successful `reload()` replaces the preserved state with the fresh disk content.

## Failure semantics

| Failure | In-memory session | Canonical file | Retry |
|---------|-------------------|----------------|-------|
| Missing file | unchanged | unchanged | Safe after creating/exporting file |
| Malformed JSON / invalid envelope / hydration | unchanged | unchanged | Fix file |
| Mutation rejected | unchanged | unchanged | Safe |
| Mutation callback exception | unchanged | unchanged | Safe after fixing callback |
| Stale disk snapshot / stale_before_replace | unchanged | unchanged | Reload, then retry |
| Persist / flush failure | unchanged | unchanged | Safe after fixing I/O |
| Reload failure (after valid load) | last known-good preserved | unchanged by session | Reload after fixing file |
| Accepted mutation | updated | updated | Idempotent re-mutate depends on caller |

Atomic writes: temp sibling file → conditional compare-before-replace → `rename` to canonical path. Failed writes must not corrupt the previous canonical snapshot.

## Future checkpoints that consume this

1. Shared worker orchestration extraction (`feature-sprint-worker-orchestration-extraction-v0.1.md`)
2. Typed implementation-result ingestion (shipped; see linked slice doc)
3. Typed review-result ingestion (shipped)
4. Durable correction + rereview packet wiring (shipped; see
   `feature-sprint-durable-correction-rereview-execution-v0.1.md`)
5. Autonomy policy + authorized one-action executor
6. Operator lease + audit
7. Resumable run-to-terminal loop (`npm run feature-sprint:run`)

## UI unchanged

Card Detail, `LifeHarnessState`, and `localStorageAdapter` are untouched. The UI remains the audit/recovery console; headless operation is optional infrastructure.
