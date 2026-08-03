import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getFeatureSprintExecutionAttempt } from "../../../src/core/featureSprintExecutionAttempt";
import { findTaskInFeatureSprintMap } from "../../../src/core/featureSprintMap";
import { getNextFeatureSprintLegalAction } from "../../../src/core/featureSprintNextLegalAction";
import {
  isReviewProfile,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse
} from "../../../src/core/featureSprintRunner";
import type { HarnessFeatureSprintReviewStatus } from "../../../src/core/types";
import { createDurableLaunchReadyDogfoodState } from "../../../src/dogfood/featureSprintDurableLaunchSeed";
import { serializeEnvelope } from "../../../src/storage/persistence";
import { createFeatureSprintBoundedReviewCorrectionLoop } from "../../../src/state/lifeHarness/featureSprintBoundedReviewCorrectionLoop";
import { createFeatureSprintCorrectionProofIngestion } from "../../../src/state/lifeHarness/featureSprintCorrectionProofIngestion";
import { createFeatureSprintHeadlessSession } from "../../../src/state/lifeHarness/featureSprintHeadlessSession";
import { createFeatureSprintImplementationProofIngestion } from "../../../src/state/lifeHarness/featureSprintImplementationProofIngestion";
import { createFeatureSprintReviewVerdictIngestion } from "../../../src/state/lifeHarness/featureSprintReviewVerdictIngestion";
import { createFeatureSprintWorkerOrchestration } from "../../../src/state/lifeHarness/featureSprintWorkerOrchestration";
import { createFeatureSprintHeadlessOrchestrationStatePort } from "../../feature-sprint-operator/featureSprintHeadlessOrchestrationStatePort";

type ReviewSpec = {
  status: Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  verdict?: string;
  nextPrompt?: string;
  followUps?: string[];
};

function successfulEnvelope(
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
    changedFiles: [".life-harness/bounded-loop.md"],
    diffStat: " .life-harness/bounded-loop.md | 1 +",
    gitStatus: "?? .life-harness/bounded-loop.md",
    verificationResults: [
      {
        command: "node --version",
        status: "passed",
        exitCode: 0,
        startedAt: "2026-07-30T18:00:20.000Z",
        completedAt: "2026-07-30T18:00:21.000Z"
      }
    ],
    executionContext: request.executionContext
  };
}

function correctionEnvelope(request: FeatureSprintRunnerRequest): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  return successfulEnvelope(
    request,
    `\`\`\`feature-correction-result
${JSON.stringify({
  findingsAddressed: [`Addressed cycle ${binding.correctionCycle}.`],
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
})}
\`\`\``
  );
}

function reviewEnvelope(
  request: FeatureSprintRunnerRequest,
  spec: ReviewSpec
): FeatureSprintRunnerResponse {
  const binding = request.attemptBinding!;
  const rereview = binding.purpose === "rereview";
  return successfulEnvelope(
    request,
    `\`\`\`feature-review-verdict
${JSON.stringify({
  status: spec.status,
  verdict:
    spec.verdict ??
    (spec.status === "accepted"
      ? "The exact correction is accepted."
      : spec.status === "blocked"
        ? "A material product decision is required."
        : "The exact defect remains."),
  nextPrompt:
    spec.nextPrompt ??
    (spec.status === "needs_changes" ? "Fix the exact remaining defect." : undefined),
  followUps: spec.followUps ?? [],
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
})}
\`\`\``
  );
}

describe("headless bounded review-correction loop", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    cleanup.forEach((directory) => rmSync(directory, { recursive: true, force: true }));
    cleanup.length = 0;
  });

  async function createHarness(
    reviews: ReviewSpec[],
    options: {
      correctionLimit?: number;
      ambiguousPurposes?: Array<"correction" | "rereview">;
    } = {}
  ) {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-bounded-loop"
    });
    const plan = seed.state.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const taskId = plan.executionTarget!.taskId;
    const task = findTaskInFeatureSprintMap(plan.sprintMap, taskId)!.task;
    if (options.correctionLimit) task.maxCorrectionAttempts = options.correctionLimit;

    const directory = mkdtempSync(join(tmpdir(), "lh-headless-bounded-loop-"));
    cleanup.push(directory);
    const stateFile = join(directory, "state.json");
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const purposes: string[] = [];
    const requests = new Map<string, FeatureSprintRunnerRequest>();
    const reviewQueue = [...reviews];
    const ambiguous = [...(options.ambiguousPurposes ?? [])];
    const responseByAttempt = new Map<string, FeatureSprintRunnerResponse>();
    let sequence = 0;
    const runner = {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/headless-bounded-loop",
          branchName: "life-harness/headless-bounded-loop"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        const purpose = request.attemptBinding?.purpose ?? "implementation";
        if ((purpose === "implementation" || purpose === "correction") && !request.workspaceBinding) {
          throw new Error("Implementation launched before workspace reservation.");
        }
        purposes.push(purpose);
        requests.set(request.attemptId!, request);
        const response =
          purpose === "correction"
            ? correctionEnvelope(request)
            : isReviewProfile(request.profile)
              ? reviewEnvelope(request, reviewQueue.shift()!)
              : successfulEnvelope(request, "Implemented the initial task.");
        const boundResponse = request.workspaceBinding
          ? {
              ...response,
              workspaceBinding: request.workspaceBinding,
              worktreePath: request.workspaceBinding.worktreePath,
              branchName: request.workspaceBinding.branchName
            }
          : response;
        responseByAttempt.set(request.attemptId!, boundResponse);
        if (ambiguous[0] === purpose) {
          ambiguous.shift();
          return {
            ok: false as const,
            profile: request.profile,
            error: "Feature Sprint runner is unreachable after accepting the attempt.",
            startedAt: "2026-07-30T18:00:00.000Z",
            completedAt: "2026-07-30T18:01:00.000Z",
            workspaceBinding: request.workspaceBinding,
            worktreePath: request.workspaceBinding?.worktreePath,
            branchName: request.workspaceBinding?.branchName
          };
        }
        return boundResponse;
      }),
      getAttemptStatus: vi.fn(async (attemptId: string) => {
        const binding = requests.get(attemptId)?.workspaceBinding;
        const result = responseByAttempt.get(attemptId)!;
        return {
          ok: true as const,
          attemptId,
          status: "completed" as const,
          runId: `runner-${attemptId}`,
          workspaceBinding: binding,
          result: binding
            ? {
                ...result,
                workspaceBinding: binding,
                worktreePath: binding.worktreePath,
                branchName: binding.branchName
              }
            : result
        };
      })
    };

    async function fresh() {
      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      expect((await session.load()).ok).toBe(true);
      const state = createFeatureSprintHeadlessOrchestrationStatePort(session);
      const workerOrchestration = createFeatureSprintWorkerOrchestration({
        state,
        runner,
        createAttemptId: () => `attempt-bounded-${++sequence}`
      });
      return {
        session,
        state,
        workerOrchestration,
        loop: createFeatureSprintBoundedReviewCorrectionLoop({
          state,
          workerOrchestration,
          correctionProofIngestion: createFeatureSprintCorrectionProofIngestion({ state }),
          reviewVerdictIngestion: createFeatureSprintReviewVerdictIngestion({ state })
        })
      };
    }

    const initial = await fresh();
    let next = getNextFeatureSprintLegalAction(initial.session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    const implementation = await initial.workerOrchestration.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    expect(implementation.ok).toBe(true);
    if (!implementation.ok) throw new Error(implementation.message);
    expect(
      (
        await createFeatureSprintImplementationProofIngestion({ state: initial.state }).ingest({
          planId: seed.planId,
          attemptId: implementation.attemptId
        })
      ).ok
    ).toBe(true);

    next = getNextFeatureSprintLegalAction(initial.session.read()!, seed.planId);
    if (!("action" in next)) throw new Error(next.error);
    const review = await initial.workerOrchestration.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });
    expect(review.ok).toBe(true);
    if (!review.ok) throw new Error(review.message);
    expect(
      (
        await createFeatureSprintReviewVerdictIngestion({ state: initial.state }).ingest({
          planId: seed.planId,
          attemptId: review.attemptId
        })
      ).ok
    ).toBe(true);

    return { seed, stateFile, runner, purposes, requests, fresh };
  }

  it("runs exactly two correction/rereview cycles to accepted without advancing", async () => {
    const harness = await createHarness([
      { status: "needs_changes", verdict: "Initial defect A." },
      { status: "needs_changes", verdict: "A materially different routine defect B." },
      { status: "accepted" }
    ]);
    const controller = await harness.fresh();
    const result = await controller.loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });

    expect(result.code).toBe("accepted");
    expect(result.cyclesExecuted).toBe(2);
    expect(harness.purposes).toEqual([
      "implementation",
      "initial_review",
      "correction",
      "rereview",
      "correction",
      "rereview"
    ]);
    expect(harness.runner.run).toHaveBeenCalledTimes(6);
    expect(result.state?.featureSprintExecutionAttempts).toHaveLength(6);
    expect(result.state?.featureSprintRunnerRuns).toHaveLength(6);
    expect(result.next).toMatchObject({ action: "advance_task" });
    expect(result.state?.featureSprintPlans[0]?.executionTarget?.taskId).toBe(
      harness.seed.state.featureSprintPlans[0]?.executionTarget?.taskId
    );
  });

  it("stops at the authoritative retry limit without a later spawn", async () => {
    const harness = await createHarness([
      { status: "needs_changes", verdict: "Initial A." },
      { status: "needs_changes", verdict: "Different B." },
      { status: "needs_changes", verdict: "Different C." }
    ]);
    const controller = await harness.fresh();
    const result = await controller.loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });

    expect(result.code).toBe("retry_limit_reached");
    expect(result.endingCycle).toBe(2);
    expect(result.correctionLimit).toBe(2);
    expect(harness.runner.run).toHaveBeenCalledTimes(6);
    expect(harness.purposes.filter((purpose) => purpose === "correction")).toHaveLength(2);
  });

  it("normalizes equivalent finding order and formatting before stopping nonconvergence", async () => {
    const harness = await createHarness(
      [
        {
          status: "needs_changes",
          verdict: "- Critical: src/a.ts must reject stale owners.\n- High: src/b.ts must bind cycles.",
          nextPrompt: "Fix both exact ownership defects."
        },
        {
          status: "needs_changes",
          verdict: "HIGH: src/b.ts must bind cycles;\nCRITICAL: src/a.ts must reject stale owners",
          nextPrompt: "  Fix both exact ownership defects. "
        },
        {
          status: "needs_changes",
          verdict: "* critical: SRC/A.TS must reject stale owners\n* high: SRC/B.TS must bind cycles",
          nextPrompt: "Fix both exact ownership defects."
        }
      ],
      { correctionLimit: 3 }
    );
    const controller = await harness.fresh();
    const result = await controller.loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });

    expect(result.code).toBe("non_converging");
    expect(result.repeatedFindingFingerprint).toMatch(/^feature-review-findings\/v1:/);
    expect(result.repeatedReviewAttemptIds).toHaveLength(3);
    expect(harness.runner.run).toHaveBeenCalledTimes(6);
    expect(harness.purposes.filter((purpose) => purpose === "correction")).toHaveLength(2);
    const replay = await (await harness.fresh()).loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });
    expect(replay.code).toBe("non_converging");
    expect(harness.runner.run).toHaveBeenCalledTimes(6);
  });

  it("preserves a blocked rereview as a terminal human decision", async () => {
    const harness = await createHarness([
      { status: "needs_changes" },
      { status: "blocked", verdict: "Architecture approval is required." }
    ]);
    const result = await (await harness.fresh()).loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });

    expect(["blocked", "human_hold"]).toContain(result.code);
    expect(harness.runner.run).toHaveBeenCalledTimes(4);
    expect(result.importedReviewAttemptId).toBe(result.rereviewAttemptIds[0]);
  });

  it("recovers exact ambiguous correction and rereview attempts across fresh sessions", async () => {
    const harness = await createHarness(
      [
        { status: "needs_changes", verdict: "Initial A." },
        { status: "needs_changes", verdict: "Different B." },
        { status: "accepted" }
      ],
      { ambiguousPurposes: ["correction", "rereview"] }
    );

    const first = await (await harness.fresh()).loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });
    expect(first.code).toBe("correction_attempt_ambiguous");

    const second = await (await harness.fresh()).loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });
    expect(second.code).toBe("rereview_attempt_ambiguous");

    const third = await (await harness.fresh()).loop.run({
      planId: harness.seed.planId,
      runnerAgent: "codex"
    });
    expect(third.code).toBe("accepted");
    expect(harness.runner.run).toHaveBeenCalledTimes(6);
    expect(harness.runner.getAttemptStatus).toHaveBeenCalledTimes(2);
    expect(harness.purposes.filter((purpose) => purpose === "correction")).toHaveLength(2);
    expect(harness.purposes.filter((purpose) => purpose === "rereview")).toHaveLength(2);
  });

  it("allows only one transport when two fresh controllers race the same action", async () => {
    const harness = await createHarness([
      { status: "needs_changes" },
      { status: "accepted" }
    ]);
    const left = await harness.fresh();
    const right = await harness.fresh();
    const [first, second] = await Promise.all([
      left.loop.run({ planId: harness.seed.planId, runnerAgent: "codex" }),
      right.loop.run({ planId: harness.seed.planId, runnerAgent: "codex" })
    ]);

    expect([first.code, second.code]).toContain("accepted");
    expect(
      [first.code, second.code].some((code) =>
        ["persistence_conflict", "recovery_required", "state_unavailable"].includes(code)
      )
    ).toBe(true);
    expect(harness.purposes.filter((purpose) => purpose === "correction")).toHaveLength(1);
    const persisted = await harness.fresh();
    const attempts =
      persisted.session
        .read()!
        .featureSprintExecutionAttempts?.filter((attempt) => attempt.purpose === "correction") ?? [];
    expect(attempts).toHaveLength(1);
    expect(getFeatureSprintExecutionAttempt(persisted.session.read()!, attempts[0]!.attemptId)).toBeTruthy();
  });
});
