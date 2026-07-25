# Feature Sprint Architecture

**Status:** Current-system reference and proposed target architecture.

**Current-state baseline:** `f836231` (`Merge pull request #7 from nrtrinid/feature/grok-review-critic`), 2026-07-21.

Use this document with the stable [vision](feature-sprint-vision.md), ordered
[roadmap](feature-sprint-roadmap.md), and [metrics policy](feature-sprint-metrics.md). Sections
explicitly labeled **Proposed** are design direction, not production contracts.

## Current state as of this revision

| Concern | Repository-backed current state |
|---------|---------------------------------|
| Workflow authority | `HarnessFeatureSprintPlan.executionModel` chooses `legacy_steps` or `sprint_map`; presence of a map alone does not make it authoritative. |
| Sprint Map | Feature plans can carry Sprint -> Story / Slice -> Task hierarchy, task dependencies, scope, verification requirements, gate state, and an execution target for `localize`, `implement`, or `review`. |
| Spec | A persisted `featureSpec` has manual approval metadata. It does not have clarified/frozen lifecycle states or a monotonic spec revision. |
| Implementation | Cursor or Codex implementation profiles can write only in a linked worktree under the configured Feature Sprint worktree root. Real Cursor is the proven primary implementation route. |
| Review | Cursor review can request a review-only model such as `cursor-grok-4.5-high`. Scoping and review use read-only modes plus pre/post Git-status mutation detection. |
| Model evidence | Runner history distinguishes requested from resolved model. Text-mode Cursor output may leave resolved identity unknown; a successful request is not treated as confirmation. |
| Artifacts | Typed plan, localization, prompt critique, review verdict, and spec-update imports exist. Life Harness also normalizes implementation proof and preserves runner evidence. |
| Gates | Import, save, normalize, verdict import, task advance/adoption, completion, and cleanup remain human-triggered. |
| Cleanup | Cleanup validates root/path/registration, blocks dirty removal until force is explicit, reconciles Git and disk state on Windows, and avoids following links/junctions during filesystem cleanup. |
| Recovery | Applied state and runner history persist. No durable in-flight CLI/model execution recovery exists. |
| Merge/deploy | No automatic commit, merge, push, or deployment. |

The baseline does **not** contain the separate Anthropic compatibility gateway branch. It must not be
described as merged Feature Sprint capability.

## Proven serial supervised flow

```text
plan or typed import
-> Sprint Map preview
-> explicit adoption of Sprint Map authority
-> task and phase selection
-> isolated Cursor implementation
-> captured diff and configured verification
-> manual implementation-output save / proof normalization
-> read-only Cursor review with optional Grok 4.5 review-model request
-> typed review-verdict import
-> manual advancement or completion
-> explicit, safety-checked worktree cleanup
```

Legacy step execution remains supported. Sprint Map is authoritative only after deliberate adoption;
legacy readiness must not bypass map target, dependency, scope, or phase gates.

### What the repository proves

- Sprint Map types, normalization, preview/adoption, execution targeting, dependency readiness, and
  task/phase attribution are implemented in `src/core/featureSprintMap.ts` and related tests.
- The runner transports typed execution context and echoes it without interpreting Sprint Map
  hierarchy or authority.
- Cursor and Codex profiles exist for scoping, review, and isolated implementation; prompt audit is
  currently Codex-only.
- Real Cursor implementation has opt-in smoke and lifecycle scripts. Mock runner and UI dogfood cover
  the manual loop without paid models.
- A Cursor review profile can request Grok 4.5 through the review-only model override without leaking
  that model choice into implementation.
- Read-only phases compare repository Git status before and after execution. Unexpected mutation is
  classified as `readonly_mutation` and requires human review; the runner does not silently revert it.
- Runner responses and history preserve output, usability, termination/failure classification,
  changed files, diff, verification, execution attribution, and model evidence within caps.
- Review verdict import is typed and remains separate from manual advancement.
- Normal cleanup blocks dirty worktrees; force cleanup is explicit and scoped to the same run.
- Windows cleanup independently reconciles Git registration and filesystem state, uses bounded
  recovery, and refuses the robocopy fallback while links or junctions remain.
- Unit, mock E2E, real-runner smoke, Grok review UI dogfood, Cursor lifecycle, and Windows cleanup
  scripts exist. Their presence proves coverage and executable dogfood paths, not that every opt-in
  real run succeeds on every machine.

No committed dogfood report at this baseline records a particular independent security-review defect.
The architecture therefore treats independent review as proven workflow authority, but does not claim
a repository-backed defect count or finding that is not present in durable evidence.

## Current component boundaries

### Feature Sprint core

`src/core/featureSprintOrchestrator.ts`, `featureSprintMap.ts`, proof, runner-history, worker-output,
and action-guide modules own rules and typed state. UI components call these rules; they do not define
an alternative workflow.

Important current distinctions:

- `steps[]` and `currentStepId` remain the legacy/compatibility lens.
- `sprintMap` plus `executionTarget` is the map-authoritative lens when explicitly adopted.
- `automationPhase` is descriptive workflow state, not a complete deterministic legal-action kernel.
- `FeatureSprintRunnerExecutionContext` is correlation metadata. The runner must not interpret it.
- The current context has `planId`, optional step/map IDs, execution model, and phase. It has no
  `cardId`, `specRevision`, `stateRevision`, or action ID.

### Local runner

`services/feature-sprint-runner/` is an optional localhost adapter. The Expo app never spawns CLI
processes directly. The runner has fixed profiles, fail-closed enable flags, no arbitrary shell
endpoint, and no commit/push behavior.

Current profiles:

| Profile | Current role | Write posture |
|---------|--------------|---------------|
| `cursor_scoping` | Repo-aware scoping | Read-only mode + mutation detection |
| `cursor_review` | Independent review; optional Grok review-model request | Read-only mode + mutation detection |
| `cursor_implementation` | Primary real implementation route | Linked worktree only |
| `codex_scoping` | Optional scoping adapter | Read-only sandbox |
| `codex_review` | Optional review adapter | Read-only sandbox |
| `codex_implementation` | Optional implementation adapter | Linked worktree only |
| `codex_prompt_audit` | Prompt audit | Read-only sandbox |

Cursor model precedence for review is review override, then general Cursor model, then CLI default.
Implementation never reads the review-only override.

### User surfaces

Card Backroom is the mutation-heavy control surface. The Feature Sprints Workbench is a dashboard.
The current UI exposes transport and gate chores explicitly; the target UI may reduce those chores
only after legal-action and artifact-application rules exist.

## Target three-layer architecture (proposed)

### 1. Feature Sprint domain kernel

The kernel owns:

- clarified specification and spec revisions;
- Sprint Map and task contracts;
- risk and autonomy policy;
- legal actions and state revisions;
- proof and verdict validation;
- correction-attempt limits;
- completion and integration rules; and
- durable audit evidence.

It remains rules-only and UI-independent. It does not call providers or launch processes.

### 2. Orchestrator / driver

The driver:

- asks the kernel for the next legal action;
- executes only that action;
- submits returned artifacts;
- retries only within policy;
- stops on human holds; and
- resumes from persisted state.

The driver must not infer workflow progress from chat, invent transitions, or apply an artifact that
the kernel rejects.

### 3. Workers and critics

Workers are replaceable adapters behind role contracts. A likely routing policy is:

```text
Cursor Auto/default -> routine implementation
Cursor + Grok 4.5 review model -> routine read-only criticism
Codex -> planning, architecture, risky work, escalation, integration review
Qwen -> future localization, low-risk implementation, tests, corrections, or calibrated review
```

These are policy defaults, not model bindings in domain state. Requested provider/model and resolved
provider/model evidence remain distinct.

## Provider-neutral worker contract (proposed)

The conceptual target is:

```ts
type SprintWorkerRequest = {
  actionId: string;
  action:
    | "clarify"
    | "localize"
    | "implement"
    | "review"
    | "correct"
    | "integrate";

  executionContext: {
    cardId: string;
    planId: string;
    sprintId?: string;
    storyId?: string;
    taskId?: string;
    phase?: string;
    specRevision: number;
    stateRevision: number;
  };

  packet: string;
  workspace?: { path: string; readOnly: boolean };
  outputContract: string;
};

type SprintWorkerResult = {
  provider: string;
  model?: string;
  output: string;
  changedFiles?: string[];
  verification?: unknown[];
  usability: string;
};
```

These names are illustrative. Production types must extend repository conventions and preserve the
existing request/response and execution-context compatibility rules; do not copy this sketch blindly.

## Next legal action kernel (proposed)

The central function should be conceptually equivalent to:

```ts
getNextFeatureSprintLegalAction(state)
```

It must be deterministic. It must not call a model, launch a process, inspect chat history, mutate
persistence, guess intent, or trust worker claims without evidence.

Representative proposed actions are:

```text
request_clarification
approve_spec
freeze_spec
adopt_sprint_map
select_task
launch_localization
save_localization
launch_implementation
save_implementation_proof
launch_review
import_review_verdict
launch_correction
save_correction_proof
advance_task
complete_sprint
human_hold
terminal_complete
```

This list is not implemented as a production union at the current baseline. The result should include
the action, stable action ID, state revision, reasons, unmet preconditions, allowed autonomy, and any
hold reason.

## Typed artifact application (proposed)

Every artifact application should validate:

- expected action ID;
- current state revision;
- plan/task/phase identity;
- frozen spec revision;
- output schema and evidence requirements;
- scope and worktree rules; and
- whether the same artifact was already applied.

Wrong-task, stale-action, wrong-spec-revision, and duplicate application must reject safely without a
partial transition. Existing typed imports and proof normalization are foundations, not the complete
application protocol.

## State and replay safety (proposed)

Required state properties:

- monotonic state revision;
- deterministic action IDs;
- stale-action rejection;
- idempotent artifact application;
- bounded correction attempts;
- durable action/audit log; and
- restart from the next legal action after persisted state reload.

Keep two durability claims separate:

```text
Cheap restart recovery:
reload persisted state -> recompute and resume from the next legal action

Expensive execution durability:
reattach to or resume an in-flight model or subprocess operation
```

Build cheap restart recovery first. Do not claim in-flight recovery until provider/process adapters
implement and prove it.

## Parallel execution boundary (proposed)

Parallel work is legal only after a shared spec and contracts freeze. Each write-capable task needs a
separate worktree, satisfied dependencies, disjoint allowed-file/resource ownership, separate proof,
and separate review. Results enter an integration candidate; combined verification and integration
review must pass before sprint completion.

Any overlapping allowed-file scope is serial initially. A worker completing its task cannot complete
the sprint or bypass the integration gate.

## Security and containment invariants

- Keep implementation writes out of the root checkout.
- Treat verification commands as user-configured trust input, never model-generated shell.
- Preserve read-only mutation detection and surface unexpected writes as a human hold.
- Never traverse links or junctions during destructive cleanup.
- Preserve S3 routing, board-mutation guardrails, Raw Lab containment, and app/services boundaries.
- Keep automatic commit, merge, push, and deployment out of scope until separately authorized.

## Known limitations

- No clarified-spec state machine or frozen spec revision.
- No deterministic legal-action kernel, state revision, or action ID.
- No general idempotent artifact-application protocol.
- No serial supervised autopilot.
- No bounded correction controller.
- No parallel write workers or integration gate implementation.
- No durable in-flight execution recovery.
- Cursor text mode may prove the requested review model was passed but not the resolved model identity.
- Human still drives save, import, advance, completion, and cleanup.
- No automatic merge or deployment.

## Existing implementation references

- Shipped/historical overview: [`feature-sprint-architecture-v0.1.md`](feature-sprint-architecture-v0.1.md)
- Shipped manual workflow: [`feature-sprint-orchestrator-v0.1.md`](feature-sprint-orchestrator-v0.1.md)
- Runner: [`../services/feature-sprint-runner/README.md`](../services/feature-sprint-runner/README.md)
- Cleanup: [`feature-sprint-worktree-cleanup-v0.1.md`](feature-sprint-worktree-cleanup-v0.1.md)
- Current legacy roadmap context: [`plans/feature-sprint-roadmap-v0.1.md`](plans/feature-sprint-roadmap-v0.1.md)
