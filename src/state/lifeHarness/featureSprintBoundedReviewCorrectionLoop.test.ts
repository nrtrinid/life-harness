import { describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import {
  isReviewProfile,
  type FeatureSprintAttemptStatusResponse,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { HarnessFeatureSprintReviewStatus } from "../../core/types";
import { createDurableLaunchReadyDogfoodState } from "../../dogfood/featureSprintDurableLaunchSeed";
import {
  buildFeatureSprintReviewFindingFingerprint,
  createFeatureSprintBoundedReviewCorrectionLoop
} from "./featureSprintBoundedReviewCorrectionLoop";
import { createFeatureSprintCorrectionProofIngestion } from "./featureSprintCorrectionProofIngestion";
import { createFeatureSprintImplementationProofIngestion } from "./featureSprintImplementationProofIngestion";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import { createFeatureSprintReviewVerdictIngestion } from "./featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "./featureSprintWorkerOrchestration";

function createMemoryPort(initial: LifeHarnessData) {
  let state = structuredClone(initial);
  let mutations = 0;
  const port: FeatureSprintOrchestrationStatePort = {
    async read() {
      return { ok: true, state: structuredClone(state) };
    },
    async mutate(operation) {
      mutations += 1;
      const proposed = operation(structuredClone(state));
      if (!proposed.ok) {
        return {
          ok: false,
          code: "mutation_rejected",
          message: proposed.message,
          detailCode: proposed.code
        };
      }
      state = structuredClone(proposed.state);
      return {
        ok: true,
        persisted: true,
        state: structuredClone(state),
        value: proposed.value
      };
    }
  };
  return {
    port,
    getState: () => structuredClone(state),
    setState: (next: LifeHarnessData) => {
      state = structuredClone(next);
    },
    getMutations: () => mutations,
    resetMutations: () => {
      mutations = 0;
    }
  };
}

function implementationResponse(
  request: FeatureSprintRunnerRequest,
  outputText = "Implemented the initial bounded-loop task."
): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText,
    startedAt: "2026-07-31T01:00:00.000Z",
    completedAt: "2026-07-31T01:01:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/bounded-loop.md"],
    diffStat: " .life-harness/bounded-loop.md | 1 +",
    gitStatus: "?? .life-harness/bounded-loop.md",
    verificationResults: [
      {
        command: "node --version",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-31T01:00:20.000Z",
        completedAt: "2026-07-31T01:00:21.000Z"
      }
    ],
    executionContext: request.executionContext
  };
}

function correctionResponse(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  return implementationResponse(
    request,
    `\`\`\`feature-correction-result
${JSON.stringify(
  {
    findingsAddressed: [`Addressed cycle ${binding.correctionCycle} findings.`],
    filesChanged: [".life-harness/bounded-loop.md"],
    verificationCommands: ["node --version"],
    verificationResults: ["node --version passed"],
    unresolvedFindings: [],
    correctionCycle: binding.correctionCycle,
    attemptId: request.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision,
    priorReviewAttemptId: binding.priorReviewAttemptId,
    reviewCycleHandoffId: binding.reviewCycleHandoffId
  },
  null,
  2
)}
\`\`\``
  );
}

type ReviewScript = (
  request: FeatureSprintRunnerRequest
) => {
  status: Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  verdict: string;
  nextPrompt?: string;
  followUps?: string[];
};

function reviewResponse(
  request: FeatureSprintRunnerRequest,
  script: ReviewScript
): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  const verdict = script(request);
  const rereview = binding.purpose === "rereview";
  return {
    ok: true,
    profile: request.profile,
    outputText: `\`\`\`feature-review-verdict
${JSON.stringify(
  {
    ...verdict,
    followUps: verdict.followUps ?? [],
    attemptId: request.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision,
    ...(rereview
      ? {
          correctionCycle: binding.correctionCycle,
          priorReviewAttemptId: binding.priorReviewAttemptId,
          correctionAttemptId: binding.correctionAttemptId,
          reviewCycleHandoffId: binding.reviewCycleHandoffId
        }
      : {})
  },
  null,
  2
)}
\`\`\``,
    startedAt: "2026-07-31T01:02:00.000Z",
    completedAt: "2026-07-31T01:03:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    executionContext: request.executionContext
  };
}

async function createReadyLoop(options: {
  reviewScript?: ReviewScript;
  correctionFactory?: (request: FeatureSprintRunnerRequest) => FeatureSprintRunnerResponse;
  getAttemptStatus?: (attemptId: string) => Promise<FeatureSprintAttemptStatusResponse>;
} = {}) {
  const reviewScript: ReviewScript =
    options.reviewScript ??
    ((request) =>
      request.attemptBinding?.purpose === "rereview" &&
      request.attemptBinding.correctionCycle === 2
        ? { status: "accepted", verdict: "Cycle two correction is accepted." }
        : request.attemptBinding?.purpose === "rereview"
          ? {
              status: "needs_changes",
              verdict: "Cycle one has a different remaining defect.",
              nextPrompt: "Fix the different remaining defect."
            }
          : {
              status: "needs_changes",
              verdict: "Initial finding A in src/core/example.ts.",
              nextPrompt: "Fix initial finding A."
            });
  const seed = createDurableLaunchReadyDogfoodState({
    repoPath: "C:/tmp/life-harness-bounded-loop"
  });
  const memory = createMemoryPort(seed.state);
  const ids = [
    "attempt-initial-implementation",
    "attempt-initial-review",
    "attempt-correction-1",
    "attempt-rereview-1",
    "attempt-correction-2",
    "attempt-rereview-2",
    "attempt-correction-3",
    "attempt-rereview-3"
  ];
  const requests: FeatureSprintRunnerRequest[] = [];
  const runner = {
    reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
      ok: true as const,
      workspaceBinding: {
        repoPath: request.repoPath,
        worktreePath: "C:/tmp/life-harness-feature-worktrees/bounded-loop",
        branchName: "life-harness/bounded-loop"
      }
    })),
    run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
      requests.push(request);
      let response: FeatureSprintRunnerResponse;
      if (request.attemptBinding?.purpose === "correction") {
        response = (options.correctionFactory ?? correctionResponse)(request);
      } else if (isReviewProfile(request.profile)) {
        response = reviewResponse(request, reviewScript);
      } else {
        response = implementationResponse(request);
      }
      return request.workspaceBinding
        ? { ...response, workspaceBinding: request.workspaceBinding, worktreePath: request.workspaceBinding.worktreePath, branchName: request.workspaceBinding.branchName }
        : response;
    }),
    getAttemptStatus: vi.fn(
      options.getAttemptStatus ??
        (async (attemptId: string): Promise<FeatureSprintAttemptStatusResponse> => {
          const attempt = memory
            .getState()
            .featureSprintExecutionAttempts?.find((item) => item.attemptId === attemptId);
          return {
            ok: true,
            attemptId,
            status: "running",
            workspaceBinding: attempt?.workspaceBinding
          };
        })
    )
  };
  const orchestration = createFeatureSprintWorkerOrchestration({
    state: memory.port,
    runner,
    createAttemptId: () => ids.shift()!
  });

  let next = getNextFeatureSprintLegalAction(memory.getState(), seed.planId);
  if (!("action" in next)) throw new Error(next.error);
  await orchestration.launch({
    planId: seed.planId,
    expectedActionId: next.actionId,
    expectedStateRevision: next.stateRevision,
    expectedAction: "launch_implementation",
    runnerAgent: "codex"
  });
  await createFeatureSprintImplementationProofIngestion({ state: memory.port }).ingest({
    planId: seed.planId,
    attemptId: "attempt-initial-implementation"
  });
  next = getNextFeatureSprintLegalAction(memory.getState(), seed.planId);
  if (!("action" in next)) throw new Error(next.error);
  await orchestration.launch({
    planId: seed.planId,
    expectedActionId: next.actionId,
    expectedStateRevision: next.stateRevision,
    expectedAction: "launch_review",
    runnerAgent: "codex"
  });
  await createFeatureSprintReviewVerdictIngestion({ state: memory.port }).ingest({
    planId: seed.planId,
    attemptId: "attempt-initial-review"
  });

  const correctionIngestion = createFeatureSprintCorrectionProofIngestion({
    state: memory.port
  });
  const verdictIngestion = createFeatureSprintReviewVerdictIngestion({
    state: memory.port
  });
  const loop = createFeatureSprintBoundedReviewCorrectionLoop({
    state: memory.port,
    workerOrchestration: orchestration,
    correctionProofIngestion: correctionIngestion,
    reviewVerdictIngestion: verdictIngestion,
    now: () => new Date("2026-07-31T02:00:00.000Z")
  });
  return {
    seed,
    memory,
    runner,
    orchestration,
    correctionIngestion,
    verdictIngestion,
    loop,
    requests
  };
}

describe("Feature Sprint bounded review-correction loop", () => {
  it("normalizes formatting and ordering for conservative finding fingerprints", () => {
    const first = `\`\`\`feature-review-verdict
${JSON.stringify({
  status: "needs_changes",
  verdict: "Fix parser ownership.",
  nextPrompt: "Update src/core/parser.ts",
  followUps: ["Run test B", "Run test A"]
})}
\`\`\``;
    const second = `\`\`\`feature-review-verdict
${JSON.stringify({
  status: "needs_changes",
  verdict: "  FIX   parser ownership. ",
  nextPrompt: "Update src/core/parser.ts",
  followUps: ["Run test A", "Run test B"]
})}
\`\`\``;
    expect(buildFeatureSprintReviewFindingFingerprint(first)).toBe(
      buildFeatureSprintReviewFindingFingerprint(second)
    );
  });

  it("runs two exact cycles to accepted without advancing the task", async () => {
    const ready = await createReadyLoop();
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result).toMatchObject({
      ok: true,
      code: "accepted",
      startingCycle: 0,
      endingCycle: 2,
      cyclesExecuted: 2,
      totalPersistedCycles: 2,
      correctionLimit: 2
    });
    expect(result.correctionAttemptIds).toEqual([
      "attempt-correction-1",
      "attempt-correction-2"
    ]);
    expect(result.rereviewAttemptIds).toEqual([
      "attempt-rereview-1",
      "attempt-rereview-2"
    ]);
    expect(ready.runner.run).toHaveBeenCalledTimes(6);
    expect(getNextFeatureSprintLegalAction(ready.memory.getState(), ready.seed.planId)).toMatchObject({
      action: "advance_task"
    });
    const plan = ready.memory.getState().featureSprintPlans.find(
      (item) => item.id === ready.seed.planId
    )!;
    expect(plan.sprintMap!.sprints[0]!.stories[0]!.tasks[0]!.status).not.toBe("done");
    expect(plan.steps.find((step) => step.id === plan.currentStepId)!.importedReviewAttemptId)
      .toBe("attempt-rereview-2");
    const persisted = ready.memory.getState();
    ready.memory.resetMutations();
    const replay = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(replay.code).toBe("accepted");
    expect(ready.memory.getMutations()).toBe(0);
    expect(ready.memory.getState()).toEqual(persisted);
    expect(ready.runner.run).toHaveBeenCalledTimes(6);
  });

  it("stops at the authoritative retry limit and replays without mutation", async () => {
    const ready = await createReadyLoop({
      reviewScript: (request) =>
        request.attemptBinding?.purpose === "rereview"
          ? {
              status: "needs_changes",
              verdict: `Different finding cycle ${request.attemptBinding.correctionCycle}.`,
              nextPrompt: `Fix different cycle ${request.attemptBinding.correctionCycle}.`
            }
          : {
              status: "needs_changes",
              verdict: "Initial unique finding.",
              nextPrompt: "Fix initial unique finding."
            }
    });
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result).toMatchObject({
      ok: true,
      code: "retry_limit_reached",
      endingCycle: 2,
      correctionLimit: 2
    });
    expect(ready.runner.run).toHaveBeenCalledTimes(6);
    const persisted = ready.memory.getState();
    ready.memory.resetMutations();
    const replay = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(replay.code).toBe("retry_limit_reached");
    expect(ready.memory.getMutations()).toBe(0);
    expect(ready.memory.getState()).toEqual(persisted);
    expect(ready.runner.run).toHaveBeenCalledTimes(6);
  });

  it("persists nonconvergence after two equivalent repeats and never starts cycle three", async () => {
    const ready = await createReadyLoop({
      reviewScript: (request) => ({
        status: "needs_changes",
        verdict:
          request.attemptBinding?.correctionCycle === 2
            ? "  Finding A in SRC/core/example.ts. "
            : "Finding A in src/core/example.ts.",
        nextPrompt: "Fix finding A.",
        followUps:
          request.attemptBinding?.correctionCycle === 2
            ? ["Run regression", "Inspect owner"]
            : ["Inspect owner", "Run regression"]
      })
    });
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result).toMatchObject({
      ok: true,
      code: "non_converging",
      endingCycle: 2
    });
    expect(result.repeatedReviewAttemptIds).toEqual([
      "attempt-rereview-2",
      "attempt-rereview-1",
      "attempt-initial-review"
    ]);
    expect(ready.runner.run).toHaveBeenCalledTimes(6);
    const persisted = ready.memory.getState();
    const attempts = persisted.featureSprintExecutionAttempts ?? [];
    expect(attempts.filter((attempt) => attempt.purpose === "correction")).toHaveLength(2);
    ready.memory.resetMutations();
    const replay = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(replay.code).toBe("non_converging");
    expect(ready.memory.getMutations()).toBe(0);
    expect(ready.memory.getState()).toEqual(persisted);
  });

  it("stops on blocked rereview and preserves the exact owner", async () => {
    const ready = await createReadyLoop({
      reviewScript: (request) =>
        request.attemptBinding?.purpose === "rereview"
          ? { status: "blocked", verdict: "Material architecture decision required." }
          : {
              status: "needs_changes",
              verdict: "Initial routine finding.",
              nextPrompt: "Fix the routine finding."
            }
    });
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result.code).toBe("blocked");
    expect(ready.runner.run).toHaveBeenCalledTimes(4);
    const step = ready.memory.getState().featureSprintPlans
      .find((plan) => plan.id === ready.seed.planId)!
      .steps.find((item) => item.id === result.stepId)!;
    expect(step.importedReviewAttemptId).toBe("attempt-rereview-1");
    expect(step.reviewStatus).toBe("blocked");
  });

  it("refuses initial implementation and initial review states", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-bounded-not-applicable"
    });
    const memory = createMemoryPort(seed.state);
    const worker = {
      launch: vi.fn(),
      recover: vi.fn()
    };
    const loop = createFeatureSprintBoundedReviewCorrectionLoop({
      state: memory.port,
      workerOrchestration: worker,
      correctionProofIngestion: { ingest: vi.fn() },
      reviewVerdictIngestion: { ingest: vi.fn() }
    });
    const result = await loop.run({ planId: seed.planId, runnerAgent: "codex" });
    expect(result.code).toBe("not_applicable");
    expect(worker.launch).not.toHaveBeenCalled();
  });

  it("stops on ambiguous correction without another launch", async () => {
    const ready = await createReadyLoop({
      correctionFactory: (request) => ({
        ok: false,
        profile: request.profile,
        error: "Feature Sprint runner is unreachable.",
        startedAt: "2026-07-31T02:00:00.000Z",
        completedAt: "2026-07-31T02:01:00.000Z"
      })
    });
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result.code).toBe("correction_attempt_ambiguous");
    expect(ready.runner.run).toHaveBeenCalledTimes(3);
    expect(
      getFeatureSprintExecutionAttempt(
        ready.memory.getState(),
        "attempt-correction-1"
      )?.status
    ).toBe("ambiguous");
  });

  it("stops on ambiguous rereview without starting the next correction", async () => {
    const ready = await createReadyLoop();
    const original = ready.runner.run.getMockImplementation()!;
    ready.runner.run.mockImplementation(async (request) => {
      if (request.attemptBinding?.purpose === "rereview") {
        return {
          ok: false,
          profile: request.profile,
          error: "Feature Sprint runner is unreachable.",
          startedAt: "2026-07-31T02:00:00.000Z",
          completedAt: "2026-07-31T02:01:00.000Z"
        };
      }
      return original(request);
    });
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result.code).toBe("rereview_attempt_ambiguous");
    expect(ready.runner.run).toHaveBeenCalledTimes(4);
    expect(
      (ready.memory.getState().featureSprintExecutionAttempts ?? []).filter(
        (attempt) => attempt.purpose === "correction"
      )
    ).toHaveLength(1);
  });

  it("validates expected task, step, and state revision before mutation", async () => {
    const ready = await createReadyLoop();
    ready.memory.resetMutations();
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex",
      expectedTaskId: "wrong-task"
    });
    expect(result.code).toBe("ownership_mismatch");
    expect(ready.memory.getMutations()).toBe(0);
    expect(ready.runner.run).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the current imported owner is not an exact attempt", async () => {
    const ready = await createReadyLoop();
    const corrupted = ready.memory.getState();
    const plan = corrupted.featureSprintPlans.find(
      (item) => item.id === ready.seed.planId
    )!;
    const step = plan.steps.find((item) => item.id === plan.currentStepId)!;
    step.importedReviewAttemptId = "missing-review-owner";
    ready.memory.setState(corrupted);
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(result.code).toBe("handoff_incompatible");
    expect(ready.runner.run).toHaveBeenCalledTimes(2);
  });

  it("uses the defensive transition guard when successful dependencies make no progress", async () => {
    const ready = await createReadyLoop();
    const noProgressWorker = {
      launch: vi.fn(async () => ({
        ok: true,
        code: "response_received",
        attemptId: "no-progress-attempt",
        attemptStatus: "response_received",
        response: {
          ok: true,
          profile: "codex_implementation",
          startedAt: "2026-07-31T02:00:00.000Z",
          completedAt: "2026-07-31T02:01:00.000Z"
        },
        state: ready.memory.getState()
      })),
      recover: vi.fn()
    };
    const noProgress = createFeatureSprintBoundedReviewCorrectionLoop({
      state: ready.memory.port,
      workerOrchestration: noProgressWorker as never,
      correctionProofIngestion: {
        ingest: vi.fn(async () => ({
          ok: true,
          code: "already_ingested"
        }))
      } as never,
      reviewVerdictIngestion: { ingest: vi.fn() }
    });
    const outcome = await noProgress.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(outcome.code).toBe("transition_guard_reached");
    expect(noProgressWorker.launch.mock.calls.length).toBeGreaterThan(1);
    expect(ready.runner.run).toHaveBeenCalledTimes(2);
  });

  it("allows at most one correction transport across concurrent invocations", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = await createReadyLoop();
    const original = ready.runner.run.getMockImplementation()!;
    ready.runner.run.mockImplementation(async (request) => {
      if (request.attemptBinding?.purpose === "correction") {
        await gate;
      }
      return original(request);
    });
    const first = ready.loop.run({ planId: ready.seed.planId, runnerAgent: "codex" });
    await vi.waitFor(() => {
      expect(ready.runner.run).toHaveBeenCalledTimes(3);
    });
    const secondLoop = createFeatureSprintBoundedReviewCorrectionLoop({
      state: ready.memory.port,
      workerOrchestration: ready.orchestration,
      correctionProofIngestion: ready.correctionIngestion,
      reviewVerdictIngestion: ready.verdictIngestion
    });
    const second = await secondLoop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex"
    });
    expect(second.code).toBe("recovery_required");
    expect(ready.runner.run).toHaveBeenCalledTimes(3);
    release();
    expect((await first).code).toBe("accepted");
  });

  it("stops before the next durable operation when cancelled", async () => {
    const ready = await createReadyLoop();
    const controller = new AbortController();
    controller.abort();
    const result = await ready.loop.run({
      planId: ready.seed.planId,
      runnerAgent: "codex",
      signal: controller.signal
    });
    expect(result.code).toBe("cancelled");
    expect(ready.runner.run).toHaveBeenCalledTimes(2);
  });
});
