import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../../src/core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../../src/core/featureSprintNextLegalAction";
import {
  isReviewProfile,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse
} from "../../../src/core/featureSprintRunner";
import type { HarnessFeatureSprintReviewStatus } from "../../../src/core/types";
import { createDurableLaunchReadyDogfoodState } from "../../../src/dogfood/featureSprintDurableLaunchSeed";
import { serializeEnvelope } from "../../../src/storage/persistence";
import { createFeatureSprintCorrectionProofIngestion } from "../../../src/state/lifeHarness/featureSprintCorrectionProofIngestion";
import { createFeatureSprintHeadlessSession } from "../../../src/state/lifeHarness/featureSprintHeadlessSession";
import { createFeatureSprintImplementationProofIngestion } from "../../../src/state/lifeHarness/featureSprintImplementationProofIngestion";
import { createFeatureSprintReviewVerdictIngestion } from "../../../src/state/lifeHarness/featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "../../../src/state/lifeHarness/featureSprintWorkerOrchestration";
import { createFeatureSprintHeadlessOrchestrationStatePort } from "../../feature-sprint-operator/featureSprintHeadlessOrchestrationStatePort";

function implementationEnvelope(
  request: FeatureSprintRunnerRequest,
  outputText: string
): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText,
    startedAt: "2026-07-30T18:00:00.000Z",
    completedAt: "2026-07-30T18:01:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/headless-correction.md"],
    diffStat: " .life-harness/headless-correction.md | 1 +",
    gitStatus: "?? .life-harness/headless-correction.md",
    verificationResults: [
      {
        command: "node --version",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T18:00:20.000Z",
        completedAt: "2026-07-30T18:00:21.000Z"
      }
    ],
    executionContext: request.executionContext,
    workspaceBinding: request.workspaceBinding,
    worktreePath: request.workspaceBinding?.worktreePath,
    branchName: request.workspaceBinding?.branchName
  };
}

function correctionEnvelope(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  return implementationEnvelope(
    request,
    `\`\`\`feature-correction-result
${JSON.stringify(
  {
    findingsAddressed: ["Resolved the exact initial review finding."],
    filesChanged: [".life-harness/headless-correction.md"],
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

function reviewEnvelope(
  request: FeatureSprintRunnerRequest,
  status: Exclude<HarnessFeatureSprintReviewStatus, "pending">
): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  const rereview = binding.purpose === "rereview";
  return {
    ok: true,
    profile: request.profile,
    outputText: `\`\`\`feature-review-verdict
${JSON.stringify(
  {
    status,
    verdict:
      status === "accepted"
        ? "Targeted rereview accepted the correction."
        : rereview
          ? "Targeted rereview found a remaining exact defect."
          : "Initial review found one exact defect.",
    nextPrompt: status === "needs_changes" ? "Fix the exact remaining defect." : undefined,
    followUps: [],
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
    startedAt: "2026-07-30T18:02:00.000Z",
    completedAt: "2026-07-30T18:03:00.000Z",
    runId: `runner-${request.attemptId}`,
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    executionContext: request.executionContext,
    workspaceBinding: request.workspaceBinding,
    worktreePath: request.workspaceBinding?.worktreePath,
    branchName: request.workspaceBinding?.branchName
  };
}

describe("headless durable correction and targeted rereview", () => {
  const cleanup: string[] = [];
  afterEach(() => {
    cleanup.forEach((directory) => rmSync(directory, { recursive: true, force: true }));
    cleanup.length = 0;
  });

  async function runOneCycle(
    finalVerdict: "accepted" | "needs_changes",
    options: { recoverCorrection?: boolean; recoverRereview?: boolean } = {}
  ) {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-correction-rereview"
    });
    const directory = mkdtempSync(join(tmpdir(), "lh-headless-correction-rereview-"));
    cleanup.push(directory);
    const stateFile = join(directory, "state.json");
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");
    let session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await session.load()).ok).toBe(true);
    let port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const ids = [
      "attempt-headless-implementation",
      "attempt-headless-initial-review",
      "attempt-headless-correction",
      "attempt-headless-rereview"
    ];
    const purposes: string[] = [];
    let correctionRequest: FeatureSprintRunnerRequest | undefined;
    let rereviewRequest: FeatureSprintRunnerRequest | undefined;
    const runner = {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/headless-correction-rereview",
          branchName: "life-harness/headless-correction-rereview"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        await Promise.resolve();
        purposes.push(request.attemptBinding?.purpose ?? "legacy");
        const durable = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
        await durable.load();
        const attempt = getFeatureSprintExecutionAttempt(durable.read()!, request.attemptId!);
        expect(attempt?.status).toBe("running");
        expect(attempt?.historyRunId).toBeTruthy();
        if (request.attemptBinding?.purpose === "correction") {
          correctionRequest = request;
          if (options.recoverCorrection) {
            return {
              ok: false,
              profile: request.profile,
              error: "Feature Sprint runner is unreachable.",
              startedAt: "2026-07-30T18:00:00.000Z",
              completedAt: "2026-07-30T18:01:00.000Z",
              workspaceBinding: request.workspaceBinding,
              worktreePath: request.workspaceBinding?.worktreePath,
              branchName: request.workspaceBinding?.branchName
            };
          }
          return correctionEnvelope(request);
        }
        if (isReviewProfile(request.profile)) {
          if (request.attemptBinding?.purpose === "rereview") {
            rereviewRequest = request;
            if (options.recoverRereview) {
              return {
                ok: false,
                profile: request.profile,
                error: "Feature Sprint runner is unreachable.",
                startedAt: "2026-07-30T18:02:00.000Z",
                completedAt: "2026-07-30T18:03:00.000Z",
                workspaceBinding: request.workspaceBinding,
                worktreePath: request.workspaceBinding?.worktreePath,
                branchName: request.workspaceBinding?.branchName
              };
            }
          }
          return reviewEnvelope(
            request,
            request.attemptBinding?.purpose === "rereview"
              ? finalVerdict
              : "needs_changes"
          );
        }
        return implementationEnvelope(request, "Implemented the initial headless task.");
      }),
      getAttemptStatus: vi.fn(async (attemptId: string) => {
        const request =
          attemptId === "attempt-headless-rereview" ? rereviewRequest! : correctionRequest!;
        return {
          ok: true,
          attemptId,
          status: "completed" as const,
          runId: `runner-${attemptId}`,
          workspaceBinding: request.workspaceBinding,
          result:
            attemptId === "attempt-headless-rereview"
              ? reviewEnvelope(request, finalVerdict)
              : correctionEnvelope(request)
        };
      })
    };
    let orchestration = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => ids.shift()!
    });

    let next = getNextFeatureSprintLegalAction(session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    expect(
      (
        await orchestration.launch({
          planId: seed.planId,
          expectedActionId: next.actionId,
          expectedStateRevision: next.stateRevision,
          expectedAction: "launch_implementation",
          runnerAgent: "codex"
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await createFeatureSprintImplementationProofIngestion({ state: port }).ingest({
          planId: seed.planId,
          attemptId: "attempt-headless-implementation"
        })
      ).ok
    ).toBe(true);

    next = getNextFeatureSprintLegalAction(session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    expect(
      (
        await orchestration.launch({
          planId: seed.planId,
          expectedActionId: next.actionId,
          expectedStateRevision: next.stateRevision,
          expectedAction: "launch_review",
          runnerAgent: "codex"
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await createFeatureSprintReviewVerdictIngestion({ state: port }).ingest({
          planId: seed.planId,
          attemptId: "attempt-headless-initial-review"
        })
      ).ok
    ).toBe(true);

    next = getNextFeatureSprintLegalAction(session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    expect(next.action).toBe("launch_correction");
    const correctionLaunch = await orchestration.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_correction",
      runnerAgent: "codex"
    });
    if (options.recoverCorrection) {
      expect(correctionLaunch.ok).toBe(false);
      const restarted = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      expect((await restarted.load()).ok).toBe(true);
      session = restarted;
      port = createFeatureSprintHeadlessOrchestrationStatePort(restarted);
      orchestration = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => ids.shift()!
      });
      const recovered = await orchestration.recover({
        planId: seed.planId,
        attemptId: "attempt-headless-correction"
      });
      expect(recovered.ok).toBe(true);
    } else {
      expect(correctionLaunch.ok).toBe(true);
    }
    expect(
      (
        await createFeatureSprintCorrectionProofIngestion({ state: port }).ingest({
          planId: seed.planId,
          attemptId: "attempt-headless-correction"
        })
      ).ok
    ).toBe(true);

    next = getNextFeatureSprintLegalAction(session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    expect(next.action).toBe("launch_review");
    const rereview = await orchestration.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });
    if (options.recoverRereview) {
      expect(rereview.ok).toBe(false);
      const restarted = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      expect((await restarted.load()).ok).toBe(true);
      session = restarted;
      port = createFeatureSprintHeadlessOrchestrationStatePort(restarted);
      orchestration = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => ids.shift()!
      });
      const recovered = await orchestration.recover({
        planId: seed.planId,
        attemptId: "attempt-headless-rereview"
      });
      expect(recovered.ok).toBe(true);
    } else {
      expect(rereview.ok).toBe(true);
    }
    const imported = await createFeatureSprintReviewVerdictIngestion({ state: port }).ingest({
      planId: seed.planId,
      attemptId: "attempt-headless-rereview"
    });
    expect(imported.ok).toBe(true);

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await reloaded.load()).ok).toBe(true);
    return {
      seed,
      persisted: reloaded.read()!,
      runner,
      purposes
    };
  }

  it("runs one exact correction cycle through accepted rereview", async () => {
    const result = await runOneCycle("accepted");
    expect(result.purposes).toEqual([
      "implementation",
      "initial_review",
      "correction",
      "rereview"
    ]);
    expect(result.runner.run).toHaveBeenCalledTimes(4);
    expect(result.persisted.featureSprintExecutionAttempts).toHaveLength(4);
    expect(result.persisted.featureSprintRunnerRuns).toHaveLength(4);
    const rereview = getFeatureSprintExecutionAttempt(
      result.persisted,
      "attempt-headless-rereview"
    )!;
    const correction = getFeatureSprintExecutionAttempt(
      result.persisted,
      "attempt-headless-correction"
    )!;
    expect(rereview).toMatchObject({
      purpose: "rereview",
      correctionCycle: 1,
      priorReviewAttemptId: "attempt-headless-initial-review",
      correctionAttemptId: correction.attemptId,
      status: "reconciled"
    });
    const plan = result.persisted.featureSprintPlans.find(
      (item) => item.id === result.seed.planId
    )!;
    const step = plan.steps.find((item) => item.id === rereview.stepId)!;
    expect(step.importedReviewAttemptId).toBe(rereview.attemptId);
    expect(step.reviewStatus).toBe("accepted");
    expect(getNextFeatureSprintLegalAction(result.persisted, result.seed.planId)).toMatchObject({
      action: "advance_task"
    });
  });

  it("stops after a needs-changes rereview with the new owner authoritative", async () => {
    const result = await runOneCycle("needs_changes");
    expect(result.runner.run).toHaveBeenCalledTimes(4);
    const plan = result.persisted.featureSprintPlans.find(
      (item) => item.id === result.seed.planId
    )!;
    const step = plan.steps.find((item) => item.id === plan.currentStepId)!;
    expect(step.importedReviewAttemptId).toBe("attempt-headless-rereview");
    expect(step.importedReviewAttemptId).not.toBe("attempt-headless-initial-review");
    expect(step.reviewStatus).toBe("needs_changes");
    expect(getNextFeatureSprintLegalAction(result.persisted, result.seed.planId)).toMatchObject({
      action: "launch_correction"
    });
    expect(result.purposes.filter((purpose) => purpose === "correction")).toHaveLength(1);
  });

  it("recovers an exact correction success after restart without relaunch", async () => {
    const result = await runOneCycle("accepted", { recoverCorrection: true });
    expect(result.runner.run).toHaveBeenCalledTimes(4);
    expect(result.runner.getAttemptStatus).toHaveBeenCalledOnce();
    expect(
      result.purposes.filter((purpose) => purpose === "correction")
    ).toHaveLength(1);
    expect(
      getFeatureSprintExecutionAttempt(
        result.persisted,
        "attempt-headless-correction"
      )?.status
    ).toBe("reconciled");
    expect(getNextFeatureSprintLegalAction(result.persisted, result.seed.planId)).toMatchObject({
      action: "advance_task"
    });
  });

  it("recovers an exact rereview success after restart without relaunch", async () => {
    const result = await runOneCycle("accepted", { recoverRereview: true });
    expect(result.runner.run).toHaveBeenCalledTimes(4);
    expect(result.runner.getAttemptStatus).toHaveBeenCalledWith(
      "attempt-headless-rereview"
    );
    expect(
      result.purposes.filter((purpose) => purpose === "rereview")
    ).toHaveLength(1);
    expect(
      getFeatureSprintExecutionAttempt(
        result.persisted,
        "attempt-headless-rereview"
      )?.status
    ).toBe("reconciled");
  });
});
