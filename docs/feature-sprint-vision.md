# Feature Sprint Vision

**Status:** Durable product authority for Feature Sprint direction.

**Current-state baseline:** `f836231` (`Merge pull request #7 from nrtrinid/feature/grok-review-critic`), 2026-07-21.

This document should change slowly. Current implementation details belong in
[`feature-sprint-architecture.md`](feature-sprint-architecture.md), sequencing belongs in
[`feature-sprint-roadmap.md`](feature-sprint-roadmap.md), and measurement rules belong in
[`feature-sprint-metrics.md`](feature-sprint-metrics.md).

## North star

> Turn one rough feature request into a controlled, low-drift software sprint that can clarify, plan, implement, verify, review, correct, integrate, and complete work with minimal human attention.

The intended long-term experience is:

```text
User provides one rough prompt or document
-> system clarifies material ambiguity
-> specification is approved and frozen
-> Sprint Map becomes authoritative
-> legal actions execute
-> proof and review control advancement
-> human is interrupted only for risk, ambiguity, failed contracts, or final acceptance
```

This is a direction, not a statement of shipped autonomy. The current product is a serial,
manually gated workflow described in the architecture document.

## Core reframe

> Life Harness is the authoritative state machine. Agents drive the machine; they do not replace or bypass it.

The goal is not:

```text
Give a model a prompt and hope it builds correctly.
```

The goal is:

```text
Give an orchestrator intent
-> orchestrator must satisfy Feature Sprint contracts
-> Life Harness determines every legal transition
```

Workers can inspect, propose, implement, review, and return artifacts. They do not decide that
workflow state advanced. Provider output is evidence submitted to Life Harness, not authority.

## Product identity

Feature Sprint should become a **model-neutral engineering control plane and operating system for
trustworthy agent work**.

It is not:

- another general coding assistant;
- a generic chat-with-repository product;
- a replacement foundation model;
- a broad project-management tool;
- a general-purpose swarm platform; or
- a custom reimplementation of Temporal, LangGraph, Inngest, or OpenHands.

The product-specific value is the Feature Sprint contract: clarified intent, bounded work, legal
actions, evidence, independent judgment, recoverable state, and explicit completion rules.

## Experience to automate

As trust is earned, routine transport and bookkeeping should disappear from the user's path:

- copying packets into chat;
- copying results back;
- manually wrapping otherwise valid typed output;
- clicking Save when proof is complete and valid;
- clicking Import when a verdict is valid and attributable;
- clicking Advance when every contract passes;
- repeatedly selecting the same provider; and
- manually choosing the next routine action.

Automation must remove chores without removing controls. A valid artifact may be applied
automatically only under an explicit autonomy policy, with an audit event and no silent transition.

## Controls that remain machine rules

These are permanent product rules even when their UI becomes less visible:

- clarify the specification before implementation;
- freeze an approved specification revision;
- give every task an explicit contract;
- enforce allowed-file and forbidden-scope rules;
- permit implementation writes only in an isolated worktree;
- require verification before review;
- attach proof to the correct plan, task, phase, and spec revision;
- preserve independent critic authority;
- require an accepted verdict before advancement;
- bound correction cycles;
- stop for risk-based human holds;
- never advance state silently;
- run combined verification and integration review after parallel work; and
- never merge or deploy automatically without a separate explicit policy.

The interface may recommend or execute a legal action. It must never invent a transition because a
worker sounded confident.

## Product principles

### Contracts over conversation

Conversation can clarify intent, but durable state is typed and attributable. The frozen spec,
Sprint Map, task contracts, proof, verdicts, and action log survive outside a chat thread.

### Evidence over self-report

Changed-file capture, verification results, read-only mutation checks, review findings, and
integration results carry more authority than a worker's claim that work is complete.

### Independent judgment

Implementation and review are separate roles. A provider may fill both roles in separate contexts
when policy permits, but the implementation result never approves itself.

### Manual before autonomous

New flows begin at Level 0 or Level 1 autonomy. Supervised and bounded autopilot unlock only after
mock coverage, real dogfood, measurable safety, and explicit policy changes.

### Recovery before in-flight durability

First make every applied artifact durable so a restart can recompute the next legal action. Do not
claim that an in-flight CLI or model process can resume unless that capability is separately built
and proven.

### Provider neutrality

Cursor, Grok, Codex, Qwen, and future providers are adapters behind role and artifact contracts.
Provider availability or model changes must not require redesigning Feature Sprint state.

### Controlled concurrency

Parallelism means dependency-aware tasks with disjoint ownership, isolated worktrees, separate
proof, and an integration gate. It does not mean a free-form swarm.

## Canonical terminology

The repository's canonical product name is **Feature Sprint**. Existing UI, types, runner paths,
and documentation consistently use it. **Sprint Builder** is an informal description of the
builder loop, not a second product, state model, or user-facing workflow name. New code and durable
documentation should use Feature Sprint.

| Term | Meaning |
|------|---------|
| **Feature Sprint** | The product capability and authoritative workflow for controlled agent-assisted feature delivery. |
| **Sprint Map** | The authoritative Feature -> Sprint -> Story / Slice -> Task execution hierarchy when `executionModel` is `sprint_map`. |
| **Story / Slice** | The persisted schema says Story; Slice is the execution-facing label. Do not create a parallel `slices[]` hierarchy. |
| **Clarified spec** | A specification whose material ambiguity has been answered enough to propose executable work. |
| **Frozen spec** | An approved, revisioned spec that workers may not silently reinterpret. This is proposed; current `featureSpec` approval has no revision counter. |
| **Spec revision** | Monotonic identity for a frozen spec version. Proposed. |
| **Task contract** | Objective, acceptance criteria, scope, dependencies, and verification requirements for one task. |
| **Legal action** | A deterministic transition or external operation that is currently allowed by state and policy. |
| **Human hold** | A typed stop caused by risk, ambiguity, stale state, failed contracts, exhausted corrections, or required acceptance. |
| **Implementation proof** | Attributable implementation output plus changed files, verification, risks, and related evidence. |
| **Review verdict** | An independent `accepted`, `needs_changes`, or `blocked` judgment attached to the correct work. |
| **Correction cycle** | One bounded implement-and-review response to `needs_changes`. |
| **Integration gate** | Combined diff, verification, and review required before parallel results can complete a sprint. |
| **Worker** | An adapter that performs a bounded action and returns an artifact. |
| **Critic** | A read-only, independent worker that evaluates evidence and returns a verdict. |
| **Orchestrator / driver** | A thin executor that asks for the next legal action and carries it out without inventing transitions. |
| **Provider** | A CLI, local service, or API integration used to reach a worker. |
| **Model** | The selected model behind a provider; requested and resolved model identity are distinct evidence. |
| **Worktree** | An isolated linked Git checkout used for write-capable implementation. |
| **Autonomy policy** | Rules that say which legal actions may run or apply without a human click. |
| **Parallel-safe task** | A task with satisfied dependencies and disjoint file/resource ownership that policy permits to run concurrently. |

## Future-agent guardrails

### Treat as authoritative

- Life Harness owns workflow state.
- Agents submit artifacts.
- Frozen specs cannot be silently reinterpreted.
- Proof controls review.
- Review controls advancement.
- Risk or failure creates a hold.
- Integration is required after parallel work.
- Providers are replaceable.

### Do not do without an approved roadmap change

- remove trust gates;
- let an agent declare itself complete;
- add free-form arbitrary-action endpoints;
- couple the domain kernel to one provider or model;
- build a generic swarm platform;
- add automatic merge or deployment;
- let parallel workers edit overlapping files;
- invent a new hierarchy merely for completeness; or
- adopt heavy orchestration infrastructure before demonstrated pain.

## Current truth and future direction

As of the baseline above, Sprint Map foundations, isolated implementation, verification capture,
typed proof and verdict handling, configurable Cursor review-model routing, and safe cleanup are
present. Clarified-spec freeze, revisioned legal actions, headless autopilot, correction policy,
parallel write workers, and in-flight recovery are not shipped.

See the [architecture](feature-sprint-architecture.md) for the exact boundary and the
[roadmap](feature-sprint-roadmap.md) for the order in which that boundary may change.
