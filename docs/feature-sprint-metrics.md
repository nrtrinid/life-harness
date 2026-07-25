# Feature Sprint Metrics and Velocity Policy

**Status:** Authoritative measurement and investment policy.

**Current-state baseline:** `f836231` (`Merge pull request #7 from nrtrinid/feature/grok-review-critic`), 2026-07-21.

This document prevents Feature Sprint infrastructure from becoming self-justifying. Use it with the
[vision](feature-sprint-vision.md), [architecture](feature-sprint-architecture.md), and
[roadmap](feature-sprint-roadmap.md).

## Measurement goal

Measure whether Feature Sprint helps finish trustworthy work with less human attention and drift.
Runner activity, agent calls, and orchestration complexity are costs or diagnostic signals, not
success by themselves.

## Execution path (proposed)

Every measured sprint should identify its path:

```ts
executionPath:
  | "direct_agent"
  | "feature_sprint_manual"
  | "feature_sprint_supervised"
  | "feature_sprint_parallel";
```

`direct_agent` is a necessary comparison group. Do not force tiny work through Feature Sprint merely
to improve Feature Sprint usage numbers.

## Core per-sprint metrics

| Metric | Definition |
|--------|------------|
| Request-to-acceptance wall time | From rough request capture to accepted completion, including waits. |
| Human active time | Time spent clarifying, clicking routine transitions, inspecting, correcting, integrating, and accepting. |
| Human-gate wait time | Time work was ready but paused for required human input. Track separately from active time. |
| Worker execution time | Provider/model/subprocess time, excluding human waits. |
| Implementation duration | Launch to usable implementation artifact. |
| Review duration | Review launch to attributable valid verdict. |
| Correction duration | Time across all correction attempts. |
| Cleanup duration | First cleanup request to reconciled clean state or terminal hold. |
| Manual transition count | Human-triggered workflow transitions, not ordinary inspection/navigation clicks. |
| Provider/model calls | Count by action, provider, requested model, and resolved model evidence when known. |
| Correction-cycle count | Number of `needs_changes` implementation/review cycles. |
| Scope violations | Unexpected or forbidden paths, resource-lock conflicts, or read-only mutations. |
| Verification failures | Failed, rejected, timed-out, or missing required verification. Keep statuses separate. |
| Review findings | Findings by severity and disposition; do not count verbosity as quality. |
| Post-completion defects | Defects attributable to the sprint after acceptance. |
| Restart/resume success | Whether persisted state recomputed the correct next legal action after restart. |
| Parallel speedup | Serial estimate divided by parallel elapsed time, including integration and conflict cost. |

Also retain task risk, changed-file count, diff size, correction limit, human-hold reason, and final
completion/abandonment outcome so comparisons remain interpretable.

## Lightweight audit event (proposed)

```ts
type FeatureSprintActionEvent = {
  actionId: string;
  action: string;
  taskId?: string;
  phase?: string;
  recommendedAt: string;
  launchedAt?: string;
  completedAt?: string;
  appliedAt?: string;
  provider?: string;
  model?: string;
  stateRevisionBefore: number;
  stateRevisionAfter?: number;
  result:
    | "recommended"
    | "running"
    | "applied"
    | "rejected"
    | "held"
    | "failed";
  correctionAttempt?: number;
};
```

This shape is proposed, not implemented. Production events should also preserve requested-versus-
resolved model evidence according to existing runner conventions rather than treating `model` as
confirmed identity.

## Derived measures

Calculate these from event and sprint data:

- **Human attention ratio:** human active time / request-to-acceptance wall time.
- **First-pass acceptance:** tasks accepted without a correction cycle.
- **Valid-artifact rate:** usable, schema-valid, attributable artifacts / worker calls.
- **Scope compliance:** tasks with no scope violation / completed tasks.
- **Verification health:** required checks passed / required checks attempted, with missing and rejected
  commands reported separately.
- **Review yield:** accepted findings that caused a correction or documented risk / total findings.
- **Restart recovery rate:** correct next-action resumes / attempted resumes.
- **Net parallel speedup:** serial estimate / (parallel runtime + integration + correction time).
- **Post-completion defect rate:** attributable defects / accepted tasks or sprints.

Do not combine these into an opaque productivity score.

## Collection rules

- Use timestamps from the authoritative state/action log when available.
- Preserve raw event identity so a duplicate/retry is not counted as new work.
- Separate transport failure, unusable output, policy rejection, and human hold.
- Record requested model and resolved model independently. Unknown resolution remains unknown.
- Compare similar risk and scope. A tiny copy edit is not a baseline for a risky architecture change.
- Include abandoned or held sprints; excluding them creates survivorship bias.
- Count integration and cleanup time in parallel and autonomy claims.
- Keep qualitative notes for unexpected friction and defects until categories stabilize.
- Treat thresholds below as directional project decisions, not statistical proof.

## Success criteria after 5-10 meaningful sprints

Feature Sprint should achieve at least one of the following without materially worsening another:

- at least 30% lower human active time;
- meaningfully lower rework;
- meaningfully fewer scope violations;
- ability to complete standard work while the user is occupied elsewhere;
- reliable restart from the next legal action; or
- clear quality improvement from independent review.

Five to ten sprints are enough for a direction check, not a statistically rigorous conclusion. Record
the task mix and use direct-agent comparisons where practical.

## Routing policy

Not every task needs the full system:

```text
Tiny, low-risk, one-file change
-> direct agent may be faster

Standard multi-file feature
-> Feature Sprint manual or supervised flow

Risky, cross-boundary, or multi-slice work
-> frozen spec + stronger holds + independent review

Disjoint multi-task work after serial flow is proven
-> Feature Sprint parallel with integration gate
```

Routing is successful when it minimizes total trustworthy completion time, not when it maximizes use
of Feature Sprint.

## Infrastructure investment rule

> Do not add major Feature Sprint infrastructure unless it removes observed recurring friction, enables measurable autonomy, or improves a tracked velocity or quality metric.

Recommended project discipline:

```text
For every one Feature Sprint infrastructure slice,
complete at least two real product slices through the system.
```

This is an operating constraint, not an immutable technical rule. Exceptions should name the observed
failure, expected metric movement, and a review date.

## Decision policy

### Continue investment when

- human active time or manual transitions trend down;
- scope/verification/review quality stays stable or improves;
- restart recovery removes real interruption cost;
- correction cycles converge within bounds; or
- parallel execution shows net speedup after integration.

### Hold or narrow when

- the same infrastructure friction does not recur;
- the proposed system measures activity rather than completion quality;
- direct-agent work is consistently faster at equal quality;
- automation shifts effort from execution to supervision without reducing total attention;
- model/provider cost drops while correction or defect cost rises; or
- integration/conflict cost erases parallel gains.

### Evaluate external orchestration when

- runs regularly last many hours;
- process/deployment restart survival becomes a requirement;
- custom retry/checkpoint code dominates driver code;
- concurrency beyond two workers is repeatedly necessary;
- orchestrator leases, cross-process queues, or multi-machine execution become operational needs.

Until then, a small restartable driver around the Life Harness domain kernel is the preferred shape.

## Metrics that must not become targets

Do not optimize for:

- number of agents or subagents;
- number of provider calls;
- number of roadmap concepts implemented;
- raw tokens consumed;
- diff size;
- hours the orchestrator stayed busy; or
- percentage of tasks forced through Feature Sprint.

These can explain cost and failure. They do not prove useful velocity.
