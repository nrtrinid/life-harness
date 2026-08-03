import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../../src/core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../../src/core/featureSprintNextLegalAction";
import {
  isImplementationProfile,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse
} from "../../../src/core/featureSprintRunner";
import type { HarnessFeatureSprintReviewStatus } from "../../../src/core/types";
import { createDurableLaunchReadyDogfoodState } from "../../../src/dogfood/featureSprintDurableLaunchSeed";
import { serializeEnvelope } from "../../../src/storage/persistence";
import { createFeatureSprintHeadlessSession } from "../../../src/state/lifeHarness/featureSprintHeadlessSession";
import { createFeatureSprintImplementationProofIngestion } from "../../../src/state/lifeHarness/featureSprintImplementationProofIngestion";
import { createFeatureSprintReviewVerdictIngestion } from "../../../src/state/lifeHarness/featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "../../../src/state/lifeHarness/featureSprintWorkerOrchestration";
import { createFeatureSprintHeadlessOrchestrationStatePort } from "../../feature-sprint-operator/featureSprintHeadlessOrchestrationStatePort";

function response(
  request: FeatureSprintRunnerRequest,
  verdict: Exclude<HarnessFeatureSprintReviewStatus, "pending">
): FeatureSprintRunnerResponse {
  if (isImplementationProfile(request.profile)) {
    return {
      ok: true,
      profile: request.profile,
      outputText: "Implemented the headless review prerequisite.",
      startedAt: "2026-07-30T15:00:00.000Z",
      completedAt: "2026-07-30T15:01:00.000Z",
      runId: "headless-implementation-run",
      runnerMode: "mock",
      terminationReason: "completed",
      failureClass: "none",
      resultUsability: "usable",
      changedFiles: [".life-harness/headless-review-prerequisite.md"],
      verificationResults: [
        {
          command: "npm run agent:typecheck",
          status: "passed",
          exitCode: 0,
          startedAt: "2026-07-30T15:00:20.000Z",
          completedAt: "2026-07-30T15:00:30.000Z"
        }
      ],
      executionContext: request.executionContext,
      workspaceBinding: request.workspaceBinding,
      worktreePath: request.workspaceBinding?.worktreePath,
      branchName: request.workspaceBinding?.branchName
    };
  }
  const binding = request.attemptBinding!;
  const artifact = {
    status: verdict,
    verdict:
      verdict === "needs_changes"
        ? "Headless review found one exact defect."
        : "Headless review accepted the implementation.",
    nextPrompt: verdict === "needs_changes" ? "Fix the exact headless defect." : undefined,
    followUps:
      verdict === "needs_changes" ? ["Preserve this finding for correction."] : [],
    attemptId: request.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision
  };
  return {
    ok: true,
    profile: request.profile,
    outputText: `\`\`\`feature-review-verdict\n${JSON.stringify(artifact, null, 2)}\n\`\`\``,
    startedAt: "2026-07-30T15:02:00.000Z",
    completedAt: "2026-07-30T15:03:00.000Z",
    runId: "headless-review-run",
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

describe("headless automatic review-verdict ingestion", () => {
  const cleanup: string[] = [];
  afterEach(() => {
    cleanup.forEach((directory) => rmSync(directory, { recursive: true, force: true }));
    cleanup.length = 0;
  });

  it.each([
    ["accepted", "advance_task"],
    ["needs_changes", "launch_correction"]
  ] as const)("reloads exact %s verdict with %s next", async (verdict, expectedNext) => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-review-verdict"
    });
    const directory = mkdtempSync(join(tmpdir(), "lh-headless-review-verdict-"));
    cleanup.push(directory);
    const stateFile = join(directory, "state.json");
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");
    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await session.load()).ok).toBe(true);
    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    let implementationSpawns = 0;
    let reviewSpawns = 0;
    const runner = {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/headless-review-verdict",
          branchName: "life-harness/headless-review-verdict"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        await Promise.resolve();
        if (isImplementationProfile(request.profile)) {
          implementationSpawns += 1;
        } else {
          reviewSpawns += 1;
        }
        const durable = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
        await durable.load();
        const attempt = getFeatureSprintExecutionAttempt(
          durable.read()!,
          request.attemptId!
        );
        expect(attempt?.status).toBe("running");
        expect(attempt?.historyRunId).toBeTruthy();
        return response(request, verdict);
      }),
      getAttemptStatus: vi.fn()
    };

    const implementation = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-headless-implementation"
    });
    const implementationAction = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in implementationAction)) return;
    expect(
      (
        await implementation.launch({
          planId: seed.planId,
          expectedActionId: implementationAction.actionId,
          expectedStateRevision: implementationAction.stateRevision,
          expectedAction: "launch_implementation",
          runnerAgent: "codex"
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await createFeatureSprintImplementationProofIngestion({
          state: port,
          now: () => new Date("2026-07-30T15:01:30.000Z")
        }).ingest({
          planId: seed.planId,
          attemptId: "attempt-headless-implementation"
        })
      ).ok
    ).toBe(true);

    const reviewAction = getNextFeatureSprintLegalAction(session.read()!, seed.planId);
    if (!("action" in reviewAction)) return;
    const review = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-headless-review"
    });
    expect(
      (
        await review.launch({
          planId: seed.planId,
          expectedActionId: reviewAction.actionId,
          expectedStateRevision: reviewAction.stateRevision,
          expectedAction: "launch_review",
          runnerAgent: "codex"
        })
      ).ok
    ).toBe(true);
    const ingested = await createFeatureSprintReviewVerdictIngestion({
      state: port,
      now: () => new Date("2026-07-30T15:04:00.000Z")
    }).ingest({
      planId: seed.planId,
      attemptId: "attempt-headless-review"
    });
    expect(ingested.ok).toBe(true);
    if (!ingested.ok) return;
    expect(ingested.next.action).toBe(expectedNext);

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await reloaded.load()).ok).toBe(true);
    const persisted = reloaded.read()!;
    const attempt = getFeatureSprintExecutionAttempt(
      persisted,
      "attempt-headless-review"
    );
    expect(attempt?.status).toBe("reconciled");
    const plan = persisted.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const step = plan.steps.find((item) => item.id === attempt?.stepId)!;
    expect(step.importedReviewAttemptId).toBe("attempt-headless-review");
    expect(step.reviewStatus).toBe(verdict);
    expect(
      persisted.featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)
        ?.importedAt
    ).toBe("2026-07-30T15:04:00.000Z");
    expect(getNextFeatureSprintLegalAction(persisted, seed.planId)).toMatchObject({
      action: expectedNext
    });
    expect(implementationSpawns).toBe(1);
    expect(reviewSpawns).toBe(1);
    expect(runner.run).toHaveBeenCalledTimes(2);

    const beforeReplay = structuredClone(persisted);
    const replay = await createFeatureSprintReviewVerdictIngestion({
      state: createFeatureSprintHeadlessOrchestrationStatePort(reloaded),
      now: () => new Date("2026-07-30T15:05:00.000Z")
    }).ingest({
      planId: seed.planId,
      attemptId: "attempt-headless-review"
    });
    expect(replay.ok && replay.code).toBe("already_ingested");
    expect(reloaded.read()).toEqual(beforeReplay);
    expect(runner.run).toHaveBeenCalledTimes(2);
  });
});
