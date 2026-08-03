import { describe, expect, it, vi } from "vitest";

import { createDurableLaunchReadyDogfoodState } from "../../dogfood/featureSprintDurableLaunchSeed";
import { getFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import type {
  FeatureSprintRunnerRequest,
  FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import { createFeatureSprintImplementationProofIngestion } from "./featureSprintImplementationProofIngestion";
import { createFeatureSprintWorkerOrchestration } from "./featureSprintWorkerOrchestration";

function successfulResponse(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText: "Implemented the exact durable task.",
    startedAt: "2026-07-30T12:00:00.000Z",
    completedAt: "2026-07-30T12:01:00.000Z",
    runId: "runner-proof-1",
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/mock-implementation-result.md"],
    diffStat: " .life-harness/mock-implementation-result.md | 1 +",
    gitStatus: "?? .life-harness/mock-implementation-result.md",
    verificationResults: [
      {
        command: "node --version",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T12:00:30.000Z",
        completedAt: "2026-07-30T12:00:31.000Z"
      }
    ],
    executionContext: request.executionContext
  };
}

function createMemoryPort(initial: LifeHarnessData, failPersist = false) {
  let state = structuredClone(initial);
  let mutationCount = 0;
  const port: FeatureSprintOrchestrationStatePort = {
    async read() {
      return { ok: true, state: structuredClone(state) };
    },
    async mutate(operation) {
      mutationCount += 1;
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
    getMutationCount: () => mutationCount,
    resetMutationCount: () => {
      mutationCount = 0;
    }
  };
}

async function createReadyAttempt(
  responseFactory: (request: FeatureSprintRunnerRequest) => FeatureSprintRunnerResponse =
    successfulResponse
) {
  const seed = createDurableLaunchReadyDogfoodState({
    repoPath: "C:/tmp/life-harness-auto-proof"
  });
  const memory = createMemoryPort(seed.state);
  const runner = {
    reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
      ok: true as const,
      workspaceBinding: {
        repoPath: request.repoPath,
        worktreePath: "C:/tmp/life-harness-feature-worktrees/proof-test",
        branchName: "life-harness/proof-test"
      }
    })),
    run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
      const response = responseFactory(request);
      return request.workspaceBinding
        ? {
            ...response,
            workspaceBinding: response.workspaceBinding ?? request.workspaceBinding,
            worktreePath: response.worktreePath ?? request.workspaceBinding.worktreePath,
            branchName: response.branchName ?? request.workspaceBinding.branchName
          }
        : response;
    }),
    getAttemptStatus: vi.fn()
  };
  const orchestration = createFeatureSprintWorkerOrchestration({
    state: memory.port,
    runner,
    createAttemptId: () => "attempt-proof-1",
    now: () => new Date("2026-07-30T12:00:00.000Z")
  });
  const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
  if (!("action" in next)) {
    throw new Error(next.error);
  }
  const launched = await orchestration.launch({
    planId: seed.planId,
    expectedActionId: next.actionId,
    expectedStateRevision: next.stateRevision,
    expectedAction: "launch_implementation",
    runnerAgent: "codex"
  });
  if (!launched.ok) {
    throw new Error(launched.message);
  }
  return { seed, memory, runner, launched };
}

function ingestion(memory: ReturnType<typeof createMemoryPort>) {
  return createFeatureSprintImplementationProofIngestion({
    state: memory.port,
    now: () => new Date("2026-07-30T12:02:00.000Z")
  });
}

describe("Feature Sprint automatic implementation-proof ingestion", () => {
  it("atomically saves exact owned proof, reconciles the attempt, and exposes launch_review", async () => {
    const ready = await createReadyAttempt();
    const before = ready.memory.getState();
    const next = getNextFeatureSprintLegalAction(before, ready.seed.planId);
    expect("action" in next && next.action).toBe("save_implementation_proof");

    const result = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toBe("proof_ingested");
    expect(result.next.action).toBe("launch_review");
    const attempt = getFeatureSprintExecutionAttempt(result.state, "attempt-proof-1");
    expect(attempt?.status).toBe("reconciled");
    const step = result.state.featureSprintPlans
      .find((plan) => plan.id === ready.seed.planId)
      ?.steps.find((item) => item.id === attempt?.stepId);
    expect(step?.implementationProof?.sourceAttemptId).toBe("attempt-proof-1");
    expect(step?.implementationProof?.sourceRunnerRunId).toBe(attempt?.historyRunId);
    expect(step?.implementationProof?.filesChanged).toEqual([
      ".life-harness/mock-implementation-result.md"
    ]);
    expect(step?.implementationProof?.verificationResult).toBe("pass");
    expect(step?.outputSummary).toBe("Implemented the exact durable task.");
  });

  it("is fully state-identical after persisted reload and does not mutate twice", async () => {
    const ready = await createReadyAttempt();
    await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    const persisted = ready.memory.getState();
    const reloaded = createMemoryPort(persisted);
    const replay = ingestion(reloaded);

    const result = await replay.ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toBe("already_ingested");
    expect(reloaded.getMutationCount()).toBe(0);
    expect(reloaded.getState()).toEqual(persisted);
  });

  it("fails when the exact attempt is missing or belongs to another plan", async () => {
    const ready = await createReadyAttempt();
    const missing = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "missing"
    });
    const wrongPlan = await ingestion(ready.memory).ingest({
      planId: "another-plan",
      attemptId: "attempt-proof-1"
    });
    expect(missing.ok || missing.code).toBe("attempt_not_found");
    expect(wrongPlan.ok || wrongPlan.code).toBe("ownership_mismatch");
  });

  it("rejects review kind and all non-ready attempt states", async () => {
    const ready = await createReadyAttempt();
    for (const status of ["claimed", "launching", "running", "ambiguous", "abandoned"] as const) {
      const state = ready.memory.getState();
      state.featureSprintExecutionAttempts = state.featureSprintExecutionAttempts?.map((attempt) =>
        attempt.attemptId === "attempt-proof-1" ? { ...attempt, status } : attempt
      );
      const memory = createMemoryPort(state);
      const result = await ingestion(memory).ingest({
        planId: ready.seed.planId,
        attemptId: "attempt-proof-1"
      });
      expect(result.ok || result.code).toBe("attempt_not_ready");
    }

    const reviewState = ready.memory.getState();
    reviewState.featureSprintExecutionAttempts = reviewState.featureSprintExecutionAttempts?.map(
      (attempt) =>
        attempt.attemptId === "attempt-proof-1"
          ? {
              ...attempt,
              profile: "codex_review",
              result: { ...attempt.result!, profile: "codex_review" }
            }
          : attempt
    );
    const wrongKind = await ingestion(createMemoryPort(reviewState)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(wrongKind.ok || wrongKind.code).toBe("wrong_attempt_kind");
  });

  it("rejects a failed attempt and successful response with failed verification", async () => {
    const ready = await createReadyAttempt();
    const failedState = ready.memory.getState();
    failedState.featureSprintExecutionAttempts =
      failedState.featureSprintExecutionAttempts?.map((attempt) =>
        attempt.attemptId === "attempt-proof-1"
          ? {
              ...attempt,
              status: "failed",
              result: {
                ...attempt.result!,
                ok: false,
                error: "implementation failed",
                resultUsability: "unusable"
              }
            }
          : attempt
      );
    const failed = await ingestion(createMemoryPort(failedState)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(failed.ok || failed.code).toBe("attempt_failed");

    const verificationReady = await createReadyAttempt((request) => ({
      ...successfulResponse(request),
      verificationResults: successfulResponse(request).verificationResults?.map((row) => ({
        ...row,
        status: "failed" as const,
        exitCode: 1
      }))
    }));
    const verification = await ingestion(verificationReady.memory).ingest({
      planId: verificationReady.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(verification.ok || verification.code).toBe("proof_apply_failed");
    expect(
      getFeatureSprintExecutionAttempt(verificationReady.memory.getState(), "attempt-proof-1")
        ?.status
    ).toBe("response_received");
  });

  it.each([
    ["taskId", "wrong-task"],
    ["stepId", "wrong-step"],
    ["phase", "review"],
    ["cardId", "wrong-card"],
    ["clarifiedSpecRevision", 999]
  ] as const)("fails closed on mismatched %s ownership", async (field, value) => {
    const ready = await createReadyAttempt();
    const state = ready.memory.getState();
    state.featureSprintExecutionAttempts = state.featureSprintExecutionAttempts?.map((attempt) =>
      attempt.attemptId === "attempt-proof-1" ? { ...attempt, [field]: value } : attempt
    );
    const result = await ingestion(createMemoryPort(state)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(result.ok || result.code).toBe("ownership_mismatch");
  });

  it("requires the exact linked succeeded compatible history row", async () => {
    const ready = await createReadyAttempt();
    const missingState = ready.memory.getState();
    missingState.featureSprintRunnerRuns = [];
    const missing = await ingestion(createMemoryPort(missingState)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(missing.ok || missing.code).toBe("history_missing");

    const incompatibleState = ready.memory.getState();
    incompatibleState.featureSprintRunnerRuns = incompatibleState.featureSprintRunnerRuns.map(
      (run) => ({ ...run, taskId: "wrong-task" })
    );
    const incompatible = await ingestion(createMemoryPort(incompatibleState)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(incompatible.ok || incompatible.code).toBe("history_incompatible");
  });

  it("rejects malformed envelopes, generic prose, and missing verification evidence", async () => {
    const malformedReady = await createReadyAttempt((request) => {
      const response = successfulResponse(request);
      delete response.runId;
      delete response.runnerMode;
      delete response.terminationReason;
      delete response.failureClass;
      delete response.resultUsability;
      return response;
    });
    const malformed = await ingestion(malformedReady.memory).ingest({
      planId: malformedReady.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(malformed.ok || malformed.code).toBe("malformed_implementation_result");

    const genericReady = await createReadyAttempt((request) => ({
      ...successfulResponse(request),
      outputText: "Looks good.",
      changedFiles: undefined,
      verificationResults: undefined
    }));
    const generic = await ingestion(genericReady.memory).ingest({
      planId: genericReady.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(generic.ok || generic.code).toBe("insufficient_evidence");
  });

  it("requires fresh save-proof action identity when expectations are supplied", async () => {
    const ready = await createReadyAttempt();
    const staleAction = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1",
      expectedActionId: "stale"
    });
    const staleRevision = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1",
      expectedStateRevision: 999
    });
    expect(staleAction.ok || staleAction.code).toBe("stale_action");
    expect(staleRevision.ok || staleRevision.code).toBe("stale_action");
  });

  it("leaves authoritative state unchanged when persistence fails", async () => {
    const ready = await createReadyAttempt();
    const before = ready.memory.getState();
    const failing = createMemoryPort(before, true);
    const result = await ingestion(failing).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(result.ok || result.code).toBe("persist_failed");
    expect(failing.getState()).toEqual(before);
    expect(
      getFeatureSprintExecutionAttempt(failing.getState(), "attempt-proof-1")?.status
    ).toBe("response_received");
  });

  it("does not select or reconcile a newer unrelated attempt/history row", async () => {
    const ready = await createReadyAttempt();
    const state = ready.memory.getState();
    const owned = getFeatureSprintExecutionAttempt(state, "attempt-proof-1")!;
    const ownedHistory = state.featureSprintRunnerRuns.find(
      (run) => run.id === owned.historyRunId
    )!;
    state.featureSprintExecutionAttempts = [
      {
        ...owned,
        attemptId: "attempt-newer-unrelated",
        status: "reconciled",
        historyRunId: "history-newer-unrelated",
        updatedAt: "2026-07-30T13:00:00.000Z"
      },
      ...(state.featureSprintExecutionAttempts ?? [])
    ];
    state.featureSprintRunnerRuns = [
      {
        ...ownedHistory,
        id: "history-newer-unrelated",
        updatedAt: "2026-07-30T13:00:00.000Z"
      },
      ...state.featureSprintRunnerRuns
    ];
    const memory = createMemoryPort(state);
    const result = await ingestion(memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    expect(result.ok).toBe(true);
    expect(
      getFeatureSprintExecutionAttempt(memory.getState(), "attempt-newer-unrelated")?.updatedAt
    ).toBe("2026-07-30T13:00:00.000Z");
  });

  it("rejects a conflicting second attempt after exact proof ownership is durable", async () => {
    const ready = await createReadyAttempt();
    await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-1"
    });
    const state = ready.memory.getState();
    const first = getFeatureSprintExecutionAttempt(state, "attempt-proof-1")!;
    const history = state.featureSprintRunnerRuns.find((run) => run.id === first.historyRunId)!;
    state.featureSprintExecutionAttempts = [
      {
        ...first,
        attemptId: "attempt-proof-2",
        status: "response_received",
        historyRunId: "history-proof-2",
        reconciledAt: undefined
      },
      ...(state.featureSprintExecutionAttempts ?? [])
    ];
    state.featureSprintRunnerRuns = [{ ...history, id: "history-proof-2" }, ...state.featureSprintRunnerRuns];
    const memory = createMemoryPort(state);
    const result = await ingestion(memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-proof-2"
    });
    expect(result.ok || result.code).toBe("ownership_mismatch");
    expect(
      state.featureSprintPlans
        .find((plan) => plan.id === ready.seed.planId)
        ?.steps.find((step) => step.id === first.stepId)?.implementationProof?.sourceAttemptId
    ).toBe("attempt-proof-1");
  });
});
