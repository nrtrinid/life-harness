import { describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import {
  isReviewProfile,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import { createDurableLaunchReadyDogfoodState } from "../../dogfood/featureSprintDurableLaunchSeed";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import { createFeatureSprintCorrectionProofIngestion } from "./featureSprintCorrectionProofIngestion";
import { createFeatureSprintImplementationProofIngestion } from "./featureSprintImplementationProofIngestion";
import { createFeatureSprintReviewVerdictIngestion } from "./featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "./featureSprintWorkerOrchestration";

function createMemoryPort(initial: LifeHarnessData, failPersist = false) {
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
      if (failPersist) {
        return { ok: false, code: "persist_failed", message: "scripted persist failure" };
      }
      state = structuredClone(proposed.state);
      return { ok: true, persisted: true, state: structuredClone(state), value: proposed.value };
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
  outputText = "Implemented initial work."
): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText,
    startedAt: "2026-07-30T16:00:00.000Z",
    completedAt: "2026-07-30T16:01:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/correction.md"],
    diffStat: " .life-harness/correction.md | 1 +",
    gitStatus: "?? .life-harness/correction.md",
    verificationResults: [
      {
        command: "node --version",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T16:00:20.000Z",
        completedAt: "2026-07-30T16:00:21.000Z"
      }
    ],
    executionContext: request.executionContext
  };
}

function reviewResponse(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  return {
    ok: true,
    profile: request.profile,
    outputText: `\`\`\`feature-review-verdict
${JSON.stringify(
  {
    status: "needs_changes",
    verdict: "One exact correction is required.",
    nextPrompt: "Fix the exact defect.",
    followUps: ["Retest the changed behavior."],
    attemptId: request.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision
  },
  null,
  2
)}
\`\`\``,
    startedAt: "2026-07-30T16:02:00.000Z",
    completedAt: "2026-07-30T16:03:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    executionContext: request.executionContext
  };
}

function correctionResponse(
  request: FeatureSprintRunnerRequest,
  mutate: (value: Record<string, unknown>) => Record<string, unknown> = (value) => value
): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  const artifact = mutate({
    findingsAddressed: ["Fixed the exact imported defect."],
    filesChanged: [".life-harness/correction.md"],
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
  });
  return implementationResponse(
    request,
    `\`\`\`feature-correction-result\n${JSON.stringify(artifact, null, 2)}\n\`\`\``
  );
}

async function readyCorrection(
  correctionFactory: (request: FeatureSprintRunnerRequest) => FeatureSprintRunnerResponse =
    correctionResponse
) {
  const seed = createDurableLaunchReadyDogfoodState({
    repoPath: "C:/tmp/life-harness-correction-proof"
  });
  const memory = createMemoryPort(seed.state);
  const ids = [
    "attempt-initial-implementation",
    "attempt-initial-review",
    "attempt-correction"
  ];
  const requests: FeatureSprintRunnerRequest[] = [];
  const runner = {
    reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
      ok: true as const,
      workspaceBinding: {
        repoPath: request.repoPath,
        worktreePath: "C:/tmp/life-harness-feature-worktrees/correction-proof",
        branchName: "life-harness/correction-proof"
      }
    })),
    run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
      requests.push(request);
      let response: FeatureSprintRunnerResponse;
      if (request.attemptBinding?.purpose === "correction") {
        response = correctionFactory(request);
      } else if (isReviewProfile(request.profile)) {
        response = reviewResponse(request);
      } else {
        response = implementationResponse(request);
      }
      return request.workspaceBinding
        ? { ...response, workspaceBinding: request.workspaceBinding, worktreePath: request.workspaceBinding.worktreePath, branchName: request.workspaceBinding.branchName }
        : response;
    }),
    getAttemptStatus: vi.fn()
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
  next = getNextFeatureSprintLegalAction(memory.getState(), seed.planId);
  if (!("action" in next)) throw new Error(next.error);
  const launched = await orchestration.launch({
    planId: seed.planId,
    expectedActionId: next.actionId,
    expectedStateRevision: next.stateRevision,
    expectedAction: "launch_correction",
    runnerAgent: "codex"
  });
  if (!launched.ok) throw new Error(launched.message);
  return { seed, memory, runner, requests };
}

describe("Feature Sprint correction-proof ingestion", () => {
  it("ingests exact correction proof and exposes targeted rereview", async () => {
    const ready = await readyCorrection();
    const before = ready.memory.getState();
    expect(getNextFeatureSprintLegalAction(before, ready.seed.planId)).toMatchObject({
      action: "save_correction_proof"
    });
    const correction = getFeatureSprintExecutionAttempt(before, "attempt-correction")!;
    expect(correction.purpose).toBe("correction");
    expect(correction.correctionCycle).toBe(1);
    expect(correction.priorReviewAttemptId).toBe("attempt-initial-review");
    expect(correction.reviewCycleHandoffId).toBeTruthy();
    expect(
      ready.requests.find((request) => request.attemptId === "attempt-correction")
        ?.promptMarkdown
    ).toContain("Imported review verdict (persisted snapshot)");

    const result = await createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port,
      now: () => new Date("2026-07-30T16:04:00.000Z")
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-correction"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toBe("correction_proof_ingested");
    expect(result.next.action).toBe("launch_review");
    expect(
      getFeatureSprintExecutionAttempt(result.state, "attempt-correction")?.status
    ).toBe("reconciled");
    const step = result.state.featureSprintPlans
      .find((plan) => plan.id === ready.seed.planId)!
      .steps.find((item) => item.id === result.stepId)!;
    expect(step.implementationProof?.sourceAttemptId).toBe("attempt-correction");
    expect(step.implementationProof?.correctionEvidence).toMatchObject({
      correctionCycle: 1,
      priorReviewAttemptId: "attempt-initial-review",
      unresolvedFindings: []
    });
  });

  it("is fully state-identical on persisted replay", async () => {
    const ready = await readyCorrection();
    const service = createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port,
      now: () => new Date("2026-07-30T16:04:00.000Z")
    });
    expect(
      (
        await service.ingest({
          planId: ready.seed.planId,
          attemptId: "attempt-correction"
        })
      ).ok
    ).toBe(true);
    const persisted = ready.memory.getState();
    ready.memory.resetMutations();
    const replay = await createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port,
      now: () => new Date("2026-07-30T17:00:00.000Z")
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-correction"
    });
    expect(replay.ok && replay.code).toBe("already_ingested");
    expect(ready.memory.getMutations()).toBe(0);
    expect(ready.memory.getState()).toEqual(persisted);
  });

  it("fails closed when persisted correction proof evidence was materially changed", async () => {
    const ready = await readyCorrection();
    await createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port,
      now: () => new Date("2026-07-30T16:04:00.000Z")
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-correction"
    });
    const changed = ready.memory.getState();
    const plan = changed.featureSprintPlans.find(
      (item) => item.id === ready.seed.planId
    )!;
    const step = plan.steps.find(
      (item) => item.implementationProof?.sourceAttemptId === "attempt-correction"
    )!;
    step.implementationProof!.knownRisks = ["materially altered risk"];
    ready.memory.setState(changed);

    const result = await createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-correction"
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("handoff_incompatible");
  });

  it("rejects malformed correction output and cycle conflicts", async () => {
    const malformed = await readyCorrection((request) =>
      implementationResponse(request, "generic correction prose")
    );
    const malformedResult = await createFeatureSprintCorrectionProofIngestion({
      state: malformed.memory.port
    }).ingest({
      planId: malformed.seed.planId,
      attemptId: "attempt-correction"
    });
    expect(malformedResult.ok).toBe(false);
    if (!malformedResult.ok) {
      expect(malformedResult.code).toBe("malformed_correction_result");
    }

    const wrongCycle = await readyCorrection((request) =>
      correctionResponse(request, (artifact) => ({ ...artifact, correctionCycle: 2 }))
    );
    const cycleResult = await createFeatureSprintCorrectionProofIngestion({
      state: wrongCycle.memory.port
    }).ingest({
      planId: wrongCycle.seed.planId,
      attemptId: "attempt-correction"
    });
    expect(cycleResult.ok).toBe(false);
    if (!cycleResult.ok) expect(cycleResult.code).toBe("cycle_mismatch");
  });

  it("rejects wrong attempt kinds and preserves response on persistence failure", async () => {
    const ready = await readyCorrection();
    const wrongKind = await createFeatureSprintCorrectionProofIngestion({
      state: ready.memory.port
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-initial-implementation"
    });
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) expect(wrongKind.code).toBe("wrong_attempt_kind");

    const failing = createMemoryPort(ready.memory.getState(), true);
    const before = failing.getState();
    const failed = await createFeatureSprintCorrectionProofIngestion({
      state: failing.port
    }).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-correction"
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe("persist_failed");
    expect(failing.getState()).toEqual(before);
    expect(
      getFeatureSprintExecutionAttempt(failing.getState(), "attempt-correction")?.result?.ok
    ).toBe(true);
  });
});
