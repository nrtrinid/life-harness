# Feature Sprint Roadmap

**Status:** Authoritative sequencing for future Feature Sprint work.

**Current-state baseline:** `f836231` (`Merge pull request #7 from nrtrinid/feature/grok-review-critic`), 2026-07-21.

This roadmap applies the [vision](feature-sprint-vision.md), the current/target
[architecture](feature-sprint-architecture.md), and the [metrics policy](feature-sprint-metrics.md).
It supersedes future sequencing in [`plans/feature-sprint-roadmap-v0.1.md`](plans/feature-sprint-roadmap-v0.1.md)
while preserving that file as historical context.

## Proven

Only repository-backed behavior belongs here:

- persisted Feature Sprint plans, living feature-spec approval, typed handoffs, and manual gates;
- Sprint Map foundations with explicit authority adoption, task contracts, dependency readiness,
  scope fields, verification requirements, task/phase selection, and execution attribution;
- optional local runner with fixed Cursor/Codex profiles and fail-closed provider gates;
- real Cursor implementation in an isolated linked worktree;
- captured Git status, changed files, diff, and user-configured verification results;
- raw worker-output evidence plus normalized implementation proof;
- typed review-verdict import with accepted/needs-changes/blocked outcomes;
- review-only Cursor model routing that can request Grok 4.5 without affecting implementation;
- honest requested-versus-resolved model evidence;
- read-only mutation detection for scoping/review;
- manual advancement, completion proof, and worktree cleanup;
- dirty-worktree force gate, Git/disk reconciliation, Windows cleanup recovery, and
  symlink/junction-safe deletion rules; and
- unit coverage, mock full-loop/spec-update/next-slice E2E, opt-in Cursor/Grok UI smokes, real
  lifecycle scripts, and cleanup dogfood scripts.

The repo proves the independent critic route and its authority boundary. It does not contain a
committed report supporting a specific real security defect finding or defect count, so the roadmap
does not treat that claim as durable evidence.

## In progress

These foundations are partial or coexist with older workflow state:

- Sprint Map is additive and deliberately adopted; legacy `steps[]` remains supported.
- Typed execution context correlates map work through the runner, but has no action ID, spec revision,
  or state revision.
- Living spec approval exists, but clarification/freeze/revision semantics do not.
- Proof and verdict types exist, but application is not a general stale-safe/idempotent protocol.
- Action-guide logic recommends manual next steps, but it is not the target legal-action kernel.
- Real provider dogfood is opt-in and machine-dependent; mock coverage remains the repeatable baseline.

No current implementation branch or unmerged plan is shipped merely because it exists locally.

## Next

The next five milestones are ordered. Do not skip to autopilot or parallel writes before the earlier
contracts are proven.

### 1. Clarified spec freeze

Add a rules-only lifecycle:

```text
draft -> clarifying -> approved -> frozen -> revision_required
```

Requirements:

- ask only material clarification questions;
- assign a monotonic revision to every frozen spec;
- place that revision in packets, actions, and artifacts;
- reject artifacts for stale or wrong spec revisions; and
- require an explicit revision path instead of silent reinterpretation.

### 2. Next legal action kernel

Add deterministic action calculation with:

- explicit action and stable action ID;
- current state revision;
- reasons and unmet preconditions;
- allowed autonomy level;
- typed human-hold reasons; and
- stale-action rejection.

Start as Level 1 recommendation. Keep all current manual gates.

### 3. Typed artifact application

Unify application rules for:

- clarification answers;
- localization output;
- implementation proof;
- review verdict;
- correction proof; and
- integration proof.

Require idempotency and reject wrong task, phase, action, state revision, or spec revision.

### 4. Mock headless loop

Exercise kernel and application contracts without real providers:

- happy path;
- failed verification stop;
- scope-violation stop;
- review `needs_changes`;
- review `blocked`;
- correction limit;
- risky-task hold;
- stale-action/artifact rejection; and
- restart/resume from the next legal action.

The headless loop must use the same domain rules as UI flows.

### 5. Serial supervised autopilot

Proposed behavior:

```text
next legal action
-> run an existing worker adapter
-> validate the returned artifact
-> auto-apply only when autonomy policy allows
-> launch independent review
-> apply an accepted verdict
-> run bounded correction when required
-> complete or create a human hold
```

Manual remains the default until repeated dogfood meets the metrics gates below. No merge or deploy is
part of this milestone.

## Autonomy levels

| Level | Name | Meaning |
|-------|------|---------|
| **0** | Manual | Human triggers every transition. This is the current default. |
| **1** | Recommend | System calculates and explains the next legal action; human executes it. |
| **2** | Supervised autopilot | System executes low-risk legal actions and stops at typed human holds. |
| **3** | Bounded sprint autopilot | A frozen tiny/standard sprint can run implementation, review, bounded corrections, and completion under policy. |
| **4** | Prompt-to-sprint | System clarifies intent and proposes spec/Sprint Map; execution begins only after approval. |

Level 4 is a long-term direction, not imminent or currently supported. Levels are per policy/task,
not a single global switch.

## Later

### Controlled parallel task execution

The target is not a free-form swarm:

```text
frozen shared contract
-> dependency-aware ready tasks
-> disjoint file/resource ownership
-> separate worktrees
-> separate proofs and reviews
-> integration candidate
-> combined verification
-> integration review
-> sprint completion
```

Rollout order:

1. Read-only subagents for localization, test discovery, or risk analysis.
2. Two write-capable workers on disjoint scopes with a conservative concurrency cap of two.
3. Integration candidate, combined verification, and independent integration review.
4. Raise concurrency only when metrics demonstrate a real bottleneck and acceptable integration risk.

Overlapping allowed-file or resource-lock scope is serial at first. Shared contracts must freeze before
dependent tasks launch.

Proposed metadata:

```ts
type ParallelTaskPolicy = {
  dependencies: string[];
  allowedFiles: string[];
  resourceLocks: string[];
  parallelPolicy: "exclusive" | "read_only_parallel" | "parallel_safe";
  integrationGroup?: string;
};
```

Map this concept onto existing task dependency and scope types rather than creating a second task
hierarchy.

### Qwen and local-model path

Adopt local capability gradually behind the same contracts.

Early roles:

- repository localization and summarization;
- risk classification assistance;
- test writing;
- documentation; and
- small corrections.

Bounded local implementation is eligible only when the spec is frozen, scope is narrow, verification
is deterministic, risk is low, and independent review is required.

Calibrate local review against Codex/Grok using false positives, missed defects, typed-output
compliance, correction usefulness, cost, and latency. Do not route acceptance authority to a local
critic merely because it is cheap.

Conceptual full-local path:

```text
Qwen planner -> proposed clarified spec
Life Harness -> validate and freeze
Qwen implementation worker -> bounded worktree change
separate Qwen context or stronger critic -> review
Life Harness -> validate proof and advance
Codex -> escalation, high-risk judgment, and integration review
```

Codex is expected to remain useful for the foreseeable future. No local runtime, model download, or
ai-gateway integration is authorized by this roadmap document alone.

## Experimental

- Calibrate provider/model routing by task risk and observed performance.
- Compare one-provider/two-context review with genuinely independent provider review.
- Measure read-only subagent usefulness before granting write capability.
- Test replay fixtures against new kernel decisions.
- Explore in-flight recovery only after next-action restart recovery is reliable and insufficient.

Experiments do not change default policy until reviewed and adopted.

## Build versus adopt

Build in Life Harness because it is product authority:

- Feature Sprint domain kernel;
- clarified/frozen-spec semantics;
- legal actions and autonomy/risk policy;
- proof, verdict, correction, and integration validation;
- task contracts and provider-neutral packets; and
- product UI and audit history.

Adopt later only when demonstrated pain justifies it:

- durable workflow engine;
- cross-process queues;
- distributed leases and worker heartbeats;
- multi-machine execution;
- general sandbox platform;
- large-scale retry/scheduling; and
- operational tracing infrastructure.

LangGraph, Inngest, Temporal, and OpenHands are candidates to evaluate, not current recommendations.
Do not recreate their general infrastructure inside Feature Sprint and do not adopt one preemptively.

Evaluate an external framework only when one or more are recurring realities:

- runs regularly last many hours;
- work must survive process or deployment restarts;
- retry/checkpoint code dominates the custom driver;
- more than two concurrent workers are required;
- multiple orchestrators need leases;
- worker queues become operationally complex; or
- cross-machine execution is necessary.

## Explicitly deferred

- free-form swarm execution;
- parallel writes with overlapping scope;
- automatic merge, push, deployment, or release;
- arbitrary shell/action endpoints;
- provider-specific state-machine logic;
- a new Story/Slice/task hierarchy parallel to Sprint Map;
- in-flight process durability before restart-from-next-action is proven;
- local-model infrastructure as a Feature Sprint dependency;
- heavy orchestration infrastructure without observed need; and
- representing unmerged Anthropic compatibility-gateway work as current capability.

## Decision gates

### Advance Level 1 -> Level 2 only when

- the mock headless matrix passes;
- stale and duplicate artifacts fail closed;
- at least 5-10 meaningful manual/recommendation sprints have measurements;
- scope and verification failures reliably create holds; and
- the user can explain and override every automatically eligible action.

### Advance Level 2 -> Level 3 only when

- bounded corrections stop at policy limits;
- restart from persisted next action is reliable;
- independent review improves or preserves quality;
- human active time falls without increased rework or post-completion defects; and
- real dogfood includes tiny and standard work, not only fixtures.

### Add write parallelism only when

- serial supervised autopilot is already reliable;
- ownership and dependency checks are deterministic;
- integration proof/verdict types exist;
- two-worker dogfood demonstrates speedup after integration cost; and
- failures cannot silently complete the sprint.

### Narrow or pivot when

- after 5-10 meaningful sprints there is no reduction in human time, rework, scope violations, or
  quality risk;
- infrastructure maintenance consumes more than the product work it enables;
- direct-agent delivery is consistently faster for the task distribution; or
- correction/integration overhead erases autonomy or parallel speedup.

The narrow path is valuable: retain Sprint Map, worktree isolation, proof, independent review, and
cleanup as a high-trust manual/recommendation system even if broader autonomy does not earn its cost.
