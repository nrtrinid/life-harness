import { describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import type {
  FeatureSprintRunnerRequest,
  FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import type { HarnessFeatureSprintReviewStatus } from "../../core/types";
import { createDurableLaunchReadyDogfoodState } from "../../dogfood/featureSprintDurableLaunchSeed";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import { createFeatureSprintImplementationProofIngestion } from "./featureSprintImplementationProofIngestion";
import { createFeatureSprintReviewVerdictIngestion } from "./featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "./featureSprintWorkerOrchestration";

function memoryPort(initial: LifeHarnessData, failPersist = false) {
  let state = structuredClone(initial);
  let mutations = 0;
  const port: FeatureSprintOrchestrationStatePort = {
    async read() {
      return { ok: true, state: structuredClone(state) };
    },
    async mutate(operation) {
      mutations += 1;
      const result = operation(structuredClone(state));
      if (!result.ok) {
        return {
          ok: false,
          code: "mutation_rejected",
          message: result.message,
          detailCode: result.code
        };
      }
      if (failPersist) {
        return { ok: false, code: "persist_failed", message: "scripted failure" };
      }
      state = structuredClone(result.state);
      return {
        ok: true,
        persisted: true,
        state: structuredClone(state),
        value: result.value
      };
    }
  };
  return {
    port,
    state: () => structuredClone(state),
    mutations: () => mutations,
    resetMutations: () => {
      mutations = 0;
    }
  };
}

function implementationResponse(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText: "Implemented review-ingestion prerequisite.",
    startedAt: "2026-07-30T14:00:00.000Z",
    completedAt: "2026-07-30T14:01:00.000Z",
    runId: "implementation-run",
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/review-verdict-prerequisite.md"],
    verificationResults: [
      {
        command: "npm run agent:typecheck",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T14:00:30.000Z",
        completedAt: "2026-07-30T14:00:40.000Z"
      }
    ],
    executionContext: request.executionContext
  };
}

function reviewResponse(
  request: FeatureSprintRunnerRequest,
  status: Exclude<HarnessFeatureSprintReviewStatus, "pending">,
  overrides: Record<string, unknown> = {}
): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  const verdict = {
    status,
    verdict: status === "needs_changes" ? "Fix the exact regression." : "Exact review accepted.",
    nextPrompt: status === "needs_changes" ? "Correct the regression." : undefined,
    followUps: status === "needs_changes" ? ["Add the missing regression test."] : [],
    attemptId: request.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision,
    ...overrides
  };
  return {
    ok: true,
    profile: request.profile,
    outputText: `Review complete.\n\n\`\`\`feature-review-verdict\n${JSON.stringify(verdict, null, 2)}\n\`\`\``,
    startedAt: "2026-07-30T14:02:00.000Z",
    completedAt: "2026-07-30T14:03:00.000Z",
    runId: "review-run",
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    executionContext: request.executionContext
  };
}

async function readyReview(
  status: Exclude<HarnessFeatureSprintReviewStatus, "pending"> = "accepted",
  reviewFactory?: (request: FeatureSprintRunnerRequest) => FeatureSprintRunnerResponse
) {
  const seed = createDurableLaunchReadyDogfoodState({
    repoPath: "C:/tmp/life-harness-review-ingestion"
  });
  const memory = memoryPort(seed.state);
  const implementation = createFeatureSprintWorkerOrchestration({
    state: memory.port,
    runner: {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/review-ingestion",
          branchName: "life-harness/review-ingestion"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        const response = implementationResponse(request);
        return request.workspaceBinding
          ? { ...response, workspaceBinding: request.workspaceBinding, worktreePath: request.workspaceBinding.worktreePath, branchName: request.workspaceBinding.branchName }
          : response;
      }),
      getAttemptStatus: vi.fn()
    },
    createAttemptId: () => "attempt-implementation"
  });
  const implementationAction = getNextFeatureSprintLegalAction(memory.state(), seed.planId);
  if (!("action" in implementationAction)) throw new Error(implementationAction.error);
  await implementation.launch({
    planId: seed.planId,
    expectedActionId: implementationAction.actionId,
    expectedStateRevision: implementationAction.stateRevision,
    expectedAction: "launch_implementation",
    runnerAgent: "codex"
  });
  const proof = await createFeatureSprintImplementationProofIngestion({
    state: memory.port,
    now: () => new Date("2026-07-30T14:01:30.000Z")
  }).ingest({ planId: seed.planId, attemptId: "attempt-implementation" });
  if (!proof.ok) throw new Error(proof.message);

  const reviewRunner = {
    reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
      ok: true as const,
      workspaceBinding: {
        repoPath: request.repoPath,
        worktreePath: "C:/tmp/life-harness-feature-worktrees/review-ingestion",
        branchName: "life-harness/review-ingestion"
      }
    })),
    run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
      reviewFactory ? reviewFactory(request) : reviewResponse(request, status)
    ),
    getAttemptStatus: vi.fn()
  };
  const review = createFeatureSprintWorkerOrchestration({
    state: memory.port,
    runner: reviewRunner,
    createAttemptId: () => "attempt-review"
  });
  const reviewAction = getNextFeatureSprintLegalAction(memory.state(), seed.planId);
  if (!("action" in reviewAction)) throw new Error(reviewAction.error);
  const launched = await review.launch({
    planId: seed.planId,
    expectedActionId: reviewAction.actionId,
    expectedStateRevision: reviewAction.stateRevision,
    expectedAction: "launch_review",
    runnerAgent: "codex"
  });
  if (!launched.ok) throw new Error(launched.message);
  return { seed, memory, reviewRunner };
}

function ingestion(memory: ReturnType<typeof memoryPort>) {
  return createFeatureSprintReviewVerdictIngestion({
    state: memory.port,
    now: () => new Date("2026-07-30T14:04:00.000Z")
  });
}

describe("automatic Feature Sprint review-verdict ingestion", () => {
  it.each([
    ["accepted", "advance_task"],
    ["needs_changes", "launch_correction"],
    ["blocked", "human_hold"]
  ] as const)("imports %s through the kernel and exposes %s", async (status, expectedNext) => {
    const ready = await readyReview(status);
    const result = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toBe("verdict_ingested");
    expect(result.classification).toBe(status);
    expect(result.next.action).toBe(expectedNext);
    const attempt = getFeatureSprintExecutionAttempt(result.state, "attempt-review");
    expect(attempt?.status).toBe("reconciled");
    const plan = result.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const step = plan.steps.find((item) => item.id === attempt?.stepId)!;
    expect(step.importedReviewAttemptId).toBe("attempt-review");
    expect(step.reviewStatus).toBe(status);
    expect(
      result.state.featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)
        ?.importedAt
    ).toBe("2026-07-30T14:04:00.000Z");
    if (status === "needs_changes") {
      expect(step.reviewVerdict).toContain("Add the missing regression test.");
    }
  });

  it("is fully state-identical on replay after persisted reload", async () => {
    const ready = await readyReview("needs_changes");
    await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    const persisted = ready.memory.state();
    const reloaded = memoryPort(persisted);
    const result = await ingestion(reloaded).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(result.ok && result.code).toBe("already_ingested");
    expect(reloaded.mutations()).toBe(0);
    expect(reloaded.state()).toEqual(persisted);
  });

  it("truthfully finishes either missing reconciliation or exact history import", async () => {
    const ready = await readyReview();
    const first = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const missingHistoryMark = structuredClone(first.state);
    missingHistoryMark.featureSprintRunnerRuns = missingHistoryMark.featureSprintRunnerRuns.map(
      (run) =>
        run.id === first.historyRunId ? { ...run, importedAt: undefined } : run
    );
    const finishedHistory = await ingestion(memoryPort(missingHistoryMark)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(finishedHistory.ok).toBe(true);
    if (!finishedHistory.ok) return;
    expect(
      finishedHistory.state.featureSprintRunnerRuns.find(
        (run) => run.id === first.historyRunId
      )?.importedAt
    ).toBe("2026-07-30T14:04:00.000Z");

    const missingReconciliation = structuredClone(first.state);
    missingReconciliation.featureSprintExecutionAttempts =
      missingReconciliation.featureSprintExecutionAttempts?.map((attempt) =>
        attempt.attemptId === "attempt-review"
          ? {
              ...attempt,
              status: "response_received",
              reconciledAt: undefined
            }
          : attempt
      );
    const historyBefore = missingReconciliation.featureSprintRunnerRuns.find(
      (run) => run.id === first.historyRunId
    )?.importedAt;
    const finishedAttempt = await ingestion(memoryPort(missingReconciliation)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(finishedAttempt.ok).toBe(true);
    if (!finishedAttempt.ok) return;
    expect(
      getFeatureSprintExecutionAttempt(finishedAttempt.state, "attempt-review")?.status
    ).toBe("reconciled");
    expect(
      finishedAttempt.state.featureSprintRunnerRuns.find(
        (run) => run.id === first.historyRunId
      )?.importedAt
    ).toBe(historyBefore);
  });

  it("rejects missing, wrong-plan, implementation, and non-ready attempts", async () => {
    const ready = await readyReview();
    expect(
      (
        await ingestion(ready.memory).ingest({
          planId: ready.seed.planId,
          attemptId: "missing"
        })
      ).code
    ).toBe("attempt_not_found");
    expect(
      (
        await ingestion(ready.memory).ingest({
          planId: "wrong-plan",
          attemptId: "attempt-review"
        })
      ).code
    ).toBe("ownership_mismatch");
    expect(
      (
        await ingestion(ready.memory).ingest({
          planId: ready.seed.planId,
          attemptId: "attempt-implementation"
        })
      ).code
    ).toBe("wrong_attempt_kind");
    for (const status of ["claimed", "launching", "running", "ambiguous"] as const) {
      const changed = ready.memory.state();
      changed.featureSprintExecutionAttempts = changed.featureSprintExecutionAttempts?.map(
        (attempt) =>
          attempt.attemptId === "attempt-review" ? { ...attempt, status } : attempt
      );
      const result = await ingestion(memoryPort(changed)).ingest({
        planId: ready.seed.planId,
        attemptId: "attempt-review"
      });
      expect(result.code).toBe("attempt_not_ready");
    }
  });

  it.each([
    ["taskId", "wrong-task"],
    ["stepId", "wrong-step"],
    ["planId", "wrong-plan"],
    ["attemptId", "wrong-attempt"],
    ["clarifiedSpecRevision", 999]
  ])("rejects structured ownership mismatch for %s", async (field, value) => {
    const ready = await readyReview("accepted", (request) =>
      reviewResponse(request, "accepted", { [field]: value })
    );
    const result = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(result.code).toBe("ownership_mismatch");
  });

  it("fails closed for malformed, generic, unsupported, and multiple artifacts", async () => {
    const cases: Array<[string, string]> = [
      ["generic prose", "malformed_review_artifact"],
      [
        "```feature-review-verdict\n{\"status\":\"surprise\",\"verdict\":\"x\"}\n```",
        "unsupported_classification"
      ],
      [
        "```feature-review-verdict\n{}\n```",
        "malformed_review_artifact"
      ],
      [
        "```feature-review-verdict\n{\"status\":\"accepted\",\"verdict\":\"a\"}\n```\n```feature-review-verdict\n{\"status\":\"needs_changes\",\"verdict\":\"b\"}\n```",
        "multiple_review_artifacts"
      ]
    ];
    for (const [outputText, code] of cases) {
      const ready = await readyReview("accepted", (request) => ({
        ...reviewResponse(request, "accepted"),
        outputText
      }));
      const result = await ingestion(ready.memory).ingest({
        planId: ready.seed.planId,
        attemptId: "attempt-review"
      });
      expect(result.code).toBe(code);
    }
  });

  it("requires exact compatible history and fresh kernel action identity", async () => {
    const ready = await readyReview();
    const attempt = getFeatureSprintExecutionAttempt(ready.memory.state(), "attempt-review")!;
    const missing = ready.memory.state();
    missing.featureSprintRunnerRuns = missing.featureSprintRunnerRuns.filter(
      (run) => run.id !== attempt.historyRunId
    );
    expect(
      (
        await ingestion(memoryPort(missing)).ingest({
          planId: ready.seed.planId,
          attemptId: "attempt-review"
        })
      ).code
    ).toBe("history_missing");
    const incompatible = ready.memory.state();
    incompatible.featureSprintRunnerRuns = incompatible.featureSprintRunnerRuns.map((run) =>
      run.id === attempt.historyRunId ? { ...run, outputText: "other" } : run
    );
    expect(
      (
        await ingestion(memoryPort(incompatible)).ingest({
          planId: ready.seed.planId,
          attemptId: "attempt-review"
        })
      ).code
    ).toBe("history_incompatible");
    expect(
      (
        await ingestion(ready.memory).ingest({
          planId: ready.seed.planId,
          attemptId: "attempt-review",
          expectedActionId: "stale"
        })
      ).code
    ).toBe("stale_action");
  });

  it("leaves state unchanged on persistence failure", async () => {
    const ready = await readyReview();
    const failing = memoryPort(ready.memory.state(), true);
    const before = failing.state();
    const result = await ingestion(failing).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(result.code).toBe("persist_failed");
    expect(failing.state()).toEqual(before);
  });

  it("never selects a newer same-binding attempt or overwrites exact ownership", async () => {
    const ready = await readyReview();
    const first = await ingestion(ready.memory).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review"
    });
    expect(first.ok).toBe(true);
    const conflict = ready.memory.state();
    const original = getFeatureSprintExecutionAttempt(conflict, "attempt-review")!;
    conflict.featureSprintExecutionAttempts?.push({
      ...original,
      attemptId: "attempt-review-newer",
      status: "response_received",
      reconciledAt: undefined
    });
    const result = await ingestion(memoryPort(conflict)).ingest({
      planId: ready.seed.planId,
      attemptId: "attempt-review-newer"
    });
    expect(result.code).toBe("ownership_mismatch");
    const step = conflict.featureSprintPlans[0]!.steps.find(
      (item) => item.id === original.stepId
    );
    expect(step?.importedReviewAttemptId).toBe("attempt-review");
  });
});
