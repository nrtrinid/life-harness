import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../../src/core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../../src/core/featureSprintNextLegalAction";
import type {
  FeatureSprintRunnerRequest,
  FeatureSprintRunnerResponse
} from "../../../src/core/featureSprintRunner";
import { createDurableLaunchReadyDogfoodState } from "../../../src/dogfood/featureSprintDurableLaunchSeed";
import { serializeEnvelope } from "../../../src/storage/persistence";
import { createFeatureSprintHeadlessSession } from "../../../src/state/lifeHarness/featureSprintHeadlessSession";
import { createFeatureSprintImplementationProofIngestion } from "../../../src/state/lifeHarness/featureSprintImplementationProofIngestion";
import { createFeatureSprintWorkerOrchestration } from "../../../src/state/lifeHarness/featureSprintWorkerOrchestration";
import { createFeatureSprintHeadlessOrchestrationStatePort } from "../../feature-sprint-operator/featureSprintHeadlessOrchestrationStatePort";

function successfulImplementationResponse(
  request: FeatureSprintRunnerRequest
): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText: "Implemented the exact headless durable task.",
    startedAt: "2026-07-30T13:00:00.000Z",
    completedAt: "2026-07-30T13:01:00.000Z",
    runId: "runner-headless-proof-1",
    runnerMode: "mock",
    terminationReason: "completed",
    failureClass: "none",
    resultUsability: "usable",
    changedFiles: [".life-harness/headless-proof-result.md"],
    diffStat: " .life-harness/headless-proof-result.md | 1 +",
    gitStatus: "?? .life-harness/headless-proof-result.md",
    verificationResults: [
      {
        command: "npm run agent:typecheck",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T13:00:30.000Z",
        completedAt: "2026-07-30T13:00:40.000Z"
      }
    ],
    executionContext: request.executionContext,
    workspaceBinding: request.workspaceBinding,
    worktreePath: request.workspaceBinding?.worktreePath,
    branchName: request.workspaceBinding?.branchName
  };
}

describe("headless automatic implementation-proof ingestion", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    for (const directory of cleanup) {
      rmSync(directory, { recursive: true, force: true });
    }
    cleanup.length = 0;
  });

  it("persists exact proof, reconciles its attempt, reloads review-ready, and never respawns", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-proof"
    });
    const directory = mkdtempSync(join(tmpdir(), "lh-headless-proof-"));
    const stateFile = join(directory, "state.json");
    cleanup.push(directory);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await session.load()).ok).toBe(true);
    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const runner = {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/headless-proof",
          branchName: "life-harness/headless-proof"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        await Promise.resolve();
        expect(request.attemptId).toBe("attempt-headless-proof-1");
        expect(request.attemptBinding?.planId).toBe(seed.planId);
        expect(request.attemptBinding?.taskId).toBe(seed.taskId);
        expect(request.attemptBinding?.stepId).toBeTruthy();
        expect(request.attemptBinding?.phase).toBe("implement");
        expect(request.attemptBinding?.profile).toBe("codex_implementation");
        expect(request.workspaceBinding).toBeDefined();

        const duringRun = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
        expect((await duringRun.load()).ok).toBe(true);
        const durable = duringRun.read()!;
        const claimed = getFeatureSprintExecutionAttempt(
          durable,
          "attempt-headless-proof-1"
        );
        expect(claimed?.status).toBe("running");
        expect(claimed?.taskId).toBe(seed.taskId);
        expect(claimed?.stepId).toBe(request.attemptBinding?.stepId);
        expect(claimed?.historyRunId).toBeTruthy();
        expect(
          durable.featureSprintRunnerRuns.find(
            (run) => run.id === claimed?.historyRunId
          )?.status
        ).toBe("running");
        return successfulImplementationResponse(request);
      }),
      getAttemptStatus: vi.fn()
    };
    const orchestration = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-headless-proof-1",
      now: () => new Date("2026-07-30T13:00:00.000Z")
    });

    const launchAction = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    expect("action" in launchAction && launchAction.action).toBe(
      "launch_implementation"
    );
    if (!("action" in launchAction)) return;
    const launched = await orchestration.launch({
      planId: seed.planId,
      expectedActionId: launchAction.actionId,
      expectedStateRevision: launchAction.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    expect(launched.ok).toBe(true);
    if (!launched.ok) return;

    const beforeIngestion = session.read()!;
    const received = getFeatureSprintExecutionAttempt(
      beforeIngestion,
      "attempt-headless-proof-1"
    );
    expect(received?.status).toBe("response_received");
    expect(received?.historyRunId).toBeTruthy();
    expect(
      beforeIngestion.featureSprintRunnerRuns.find(
        (run) => run.id === received?.historyRunId
      )?.status
    ).toBe("succeeded");
    expect(
      getNextFeatureSprintLegalAction(beforeIngestion, seed.planId)
    ).toMatchObject({ action: "save_implementation_proof" });

    const ingestion = createFeatureSprintImplementationProofIngestion({
      state: port,
      now: () => new Date("2026-07-30T13:02:00.000Z")
    });
    const ingested = await ingestion.ingest({
      planId: seed.planId,
      attemptId: "attempt-headless-proof-1"
    });
    expect(ingested.ok).toBe(true);
    if (!ingested.ok) return;
    expect(ingested.code).toBe("proof_ingested");
    expect(ingested.next.action).toBe("launch_review");

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    expect((await reloaded.load()).ok).toBe(true);
    const persisted = reloaded.read()!;
    const attempt = getFeatureSprintExecutionAttempt(
      persisted,
      "attempt-headless-proof-1"
    );
    expect(attempt?.status).toBe("reconciled");
    expect(attempt?.reconciledAt).toBe("2026-07-30T13:02:00.000Z");
    expect(
      persisted.featureSprintRunnerRuns.find(
        (run) => run.id === attempt?.historyRunId
      )?.status
    ).toBe("succeeded");
    const plan = persisted.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const proof = plan.steps.find((step) => step.id === attempt?.stepId)
      ?.implementationProof;
    expect(proof?.sourceAttemptId).toBe("attempt-headless-proof-1");
    expect(proof?.sourceRunnerRunId).toBe(attempt?.historyRunId);
    expect(proof?.filesChanged).toEqual([
      ".life-harness/headless-proof-result.md"
    ]);
    expect(proof?.testsRun).toEqual(["npm run agent:typecheck"]);
    expect(plan.stateRevision).toBe(ingested.stateRevision);
    expect(plan.stateRevision).toBeGreaterThan(launchAction.stateRevision);
    expect(getNextFeatureSprintLegalAction(persisted, seed.planId)).toMatchObject({
      action: "launch_review"
    });
    expect(runner.run).toHaveBeenCalledTimes(1);

    const beforeReplay = structuredClone(persisted);
    const replayPort = createFeatureSprintHeadlessOrchestrationStatePort(reloaded);
    const replay = await createFeatureSprintImplementationProofIngestion({
      state: replayPort,
      now: () => new Date("2026-07-30T13:03:00.000Z")
    }).ingest({
      planId: seed.planId,
      attemptId: "attempt-headless-proof-1"
    });
    expect(replay.ok, JSON.stringify(replay)).toBe(true);
    if (!replay.ok) return;
    expect(replay.code).toBe("already_ingested");
    expect(reloaded.read()).toEqual(beforeReplay);
    expect(runner.run).toHaveBeenCalledTimes(1);
  });
});
