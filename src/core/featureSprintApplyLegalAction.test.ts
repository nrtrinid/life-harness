import { describe, expect, it } from "vitest";

import {
  applyFeatureSprintLegalAction,
  validateReviewVerdictAttemptOwnership
} from "./featureSprintApplyLegalAction";
import {
  attachFeatureSprintExecutionAttemptResponse,
  claimFeatureSprintExecutionAttempt,
  markFeatureSprintExecutionAttemptRunning
} from "./featureSprintExecutionAttempt";
import {
  createMockKernelSprintSeed,
  defaultHappyPathScript,
  reviewFence
} from "./featureSprintKernelDogfood";
import { buildApplyInputFromPresentation } from "./featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "./featureSprintNextLegalAction";
import {
  hasStepPromptLocalization,
  updateFeatureSprintStep
} from "./featureSprintOrchestrator";
import { resolvePlanStateRevision } from "./featureSprintTaskContract";
import type { LifeHarnessData } from "./lifeHarnessData";
import type { HarnessFeatureSprintExecutionAttempt } from "./types";

const SAMPLE_LOCALIZATION_BLOCK = `
\`\`\`feature-prompt-localization
{
  "likelyFiles": ["src/core/featureSprintNextLegalAction.ts"],
  "existingHelpers": ["getNextFeatureSprintLegalAction"],
  "testsToRun": ["npm test -- featureSprintApplyLegalAction"],
  "risks": ["Stale action rejection"],
  "revisedImplementationPrompt": "Apply localization through kernel."
}
\`\`\`
`;

function advanceSeedThroughAdopt(state: LifeHarnessData, planId: string) {
  let working = state;
  for (let i = 0; i < 8; i += 1) {
    const next = getNextFeatureSprintLegalAction(working, planId);
    if (!("action" in next)) {
      break;
    }
    if (next.action === "launch_implementation" || next.action === "human_hold") {
      break;
    }
    const applied = applyFeatureSprintLegalAction(working, buildApplyInputFromPresentation(next));
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      break;
    }
    working = applied.state;
  }
  return working;
}

function stateExpectingSaveLocalization(seed: ReturnType<typeof createMockKernelSprintSeed>) {
  let state = advanceSeedThroughAdopt(seed.state, seed.planId);
  const plan = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
  const target = plan.executionTarget ?? {
    sprintId: "sprint-1",
    storyId: "story-1",
    taskId: seed.taskId,
    phase: "localize" as const
  };
  state = {
    ...state,
    featureSprintPlans: state.featureSprintPlans.map((item) =>
      item.id === seed.planId
        ? {
            ...item,
            executionTarget: { ...target, phase: "localize" }
          }
        : item
    )
  };
  const launch = getNextFeatureSprintLegalAction(state, seed.planId);
  expect("action" in launch && launch.action).toBe("launch_localization");
  if (!("action" in launch)) {
    throw new Error("expected launch_localization");
  }
  const launched = applyFeatureSprintLegalAction(state, buildApplyInputFromPresentation(launch));
  expect(launched.ok).toBe(true);
  if (!launched.ok) {
    throw new Error("expected launch_localization apply");
  }
  expect(launched.state.featureSprintPlans[0]?.automationPhase).toBe("localizing");
  const saveNext = getNextFeatureSprintLegalAction(launched.state, seed.planId);
  expect("action" in saveNext && saveNext.action).toBe("save_localization");
  return { state: launched.state, saveNext, launchRevision: resolvePlanStateRevision(launched.state.featureSprintPlans[0]!) };
}

describe("applyFeatureSprintLegalAction save_localization", () => {
  it("applies valid localization and advances next legal action", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext, launchRevision } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const applied = applyFeatureSprintLegalAction(state, {
      planId: seed.planId,
      actionId: saveNext.actionId,
      stateRevision: saveNext.stateRevision,
      expectedAction: "save_localization",
      artifact: {
        type: "localization",
        planId: seed.planId,
        taskId: seed.taskId,
        frozenSpecRevision: 1,
        text: SAMPLE_LOCALIZATION_BLOCK
      }
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const plan = applied.state.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const step = plan.steps.find((item) => item.id === plan.currentStepId);
    expect(hasStepPromptLocalization(step)).toBe(true);
    expect(resolvePlanStateRevision(plan)).toBe(launchRevision + 1);
    expect("action" in applied.next && applied.next.action).not.toBe("save_localization");
  });

  it("records exactly one applied audit entry", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const beforeAudit = state.featureSprintPlans[0]?.actionAuditLog?.length ?? 0;
    const applied = applyFeatureSprintLegalAction(state, buildApplyInputFromPresentation(saveNext, {
      type: "localization",
      planId: seed.planId,
      taskId: seed.taskId,
      frozenSpecRevision: 1,
      text: SAMPLE_LOCALIZATION_BLOCK
    }));
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const afterAudit = applied.state.featureSprintPlans[0]?.actionAuditLog?.length ?? 0;
    expect(afterAudit).toBe(beforeAudit + 1);
    expect(applied.audit.result).toBe("applied");
    expect(applied.audit.action).toBe("save_localization");
  });

  it("rejects malformed localization artifact", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const rejected = applyFeatureSprintLegalAction(state, buildApplyInputFromPresentation(saveNext, {
      type: "localization",
      planId: seed.planId,
      taskId: seed.taskId,
      frozenSpecRevision: 1,
      text: "not a localization fence"
    }));
    expect(rejected.ok).toBe(false);
  });

  it("rejects frozen spec revision mismatch", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const rejected = applyFeatureSprintLegalAction(state, buildApplyInputFromPresentation(saveNext, {
      type: "localization",
      planId: seed.planId,
      taskId: seed.taskId,
      frozenSpecRevision: 99,
      text: SAMPLE_LOCALIZATION_BLOCK
    }));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error).toContain("revision");
    }
  });

  it("rejects wrong task id", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const rejected = applyFeatureSprintLegalAction(state, buildApplyInputFromPresentation(saveNext, {
      type: "localization",
      planId: seed.planId,
      taskId: "wrong-task",
      frozenSpecRevision: 1,
      text: SAMPLE_LOCALIZATION_BLOCK
    }));
    expect(rejected.ok).toBe(false);
  });

  it("rejects replay with stale action identity after successful apply", () => {
    const seed = createMockKernelSprintSeed({});
    const { state, saveNext } = stateExpectingSaveLocalization(seed);
    if (!("action" in saveNext)) {
      return;
    }
    const artifact = {
      type: "localization" as const,
      planId: seed.planId,
      taskId: seed.taskId,
      frozenSpecRevision: 1,
      text: SAMPLE_LOCALIZATION_BLOCK
    };
    const applied = applyFeatureSprintLegalAction(
      state,
      buildApplyInputFromPresentation(saveNext, artifact)
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const replay = applyFeatureSprintLegalAction(
      applied.state,
      buildApplyInputFromPresentation(saveNext, artifact)
    );
    expect(replay.ok).toBe(false);
  });
});

function stateExpectingImportReviewVerdict() {
  const seed = createMockKernelSprintSeed({});
  const script = defaultHappyPathScript(1);
  let state = seed.state;
  let now = new Date("2026-07-22T12:00:00.000Z");

  for (let i = 0; i < 24; i += 1) {
    const next = getNextFeatureSprintLegalAction(state, seed.planId, now);
    if (!("action" in next)) {
      throw new Error(`Expected legal action, got hold/error at step ${i}`);
    }
    if (next.action === "import_review_verdict") {
      const plan = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      const stepId = plan.currentStepId!;
      const step = plan.steps.find((item) => item.id === stepId)!;
      expect(step.implementationProof).toBeTruthy();
      expect(step.reviewVerdict).toBeTruthy();
      return { seed, state, next, plan, stepId, taskId: seed.taskId };
    }
    if (next.action === "human_hold" || next.action === "terminal_complete") {
      throw new Error(`Stopped early on ${next.action}`);
    }

    const plan = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
    let artifact:
      | {
          type: "implementation_proof";
          planId: string;
          taskId: string;
          frozenSpecRevision: number;
          changedFiles: string[];
          rawOutput: string;
          verificationResult: "pass";
          testsRun: string[];
        }
      | {
          type: "review_verdict";
          planId: string;
          taskId: string;
          frozenSpecRevision: number;
          text: string;
        }
      | undefined;

    if (next.action === "save_implementation_proof" || next.action === "save_correction_proof") {
      const proof = script.implementationProof!;
      artifact = {
        type: "implementation_proof",
        planId: seed.planId,
        taskId: next.executionContext?.taskId ?? seed.taskId,
        frozenSpecRevision: proof.frozenSpecRevision,
        changedFiles: proof.changedFiles,
        rawOutput: proof.rawOutput,
        verificationResult: "pass",
        testsRun: proof.testsRun ?? []
      };
    }

    const applied = applyFeatureSprintLegalAction(
      state,
      buildApplyInputFromPresentation(next, artifact),
      now
    );
    if (!applied.ok) {
      throw new Error(applied.error);
    }
    state = applied.state;

    if (next.action === "launch_implementation") {
      const after = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      const stepId = after.currentStepId!;
      const proof = script.implementationProof!;
      const injected = updateFeatureSprintStep(
        state,
        seed.planId,
        stepId,
        {
          outputSummary: proof.rawOutput,
          status: "sent",
          frozenSpecRevision: proof.frozenSpecRevision
        },
        now
      );
      if (!injected.ok || !injected.state) {
        throw new Error(("error" in injected ? injected.error : undefined) ?? "inject output failed");
      }
      state = injected.state;
    }

    if (next.action === "launch_review") {
      const after = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      const stepId = after.currentStepId!;
      const injected = updateFeatureSprintStep(
        state,
        seed.planId,
        stepId,
        {
          reviewVerdict: script.reviewVerdictText
        },
        now
      );
      if (!injected.ok || !injected.state) {
        throw new Error(("error" in injected ? injected.error : undefined) ?? "inject review failed");
      }
      const bumped = injected.state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      state = {
        ...injected.state,
        featureSprintPlans: injected.state.featureSprintPlans.map((item) =>
          item.id === seed.planId
            ? {
                ...bumped,
                steps: bumped.steps.map((step) =>
                  step.id === stepId
                    ? { ...step, reviewStatus: undefined, reviewVerdict: script.reviewVerdictText }
                    : step
                )
              }
            : item
        )
      };
    }

    now = new Date(now.getTime() + 1000);
  }

  throw new Error("Did not reach import_review_verdict");
}

function claimReviewAttempt(
  state: LifeHarnessData,
  input: {
    planId: string;
    taskId: string;
    stepId: string;
    actionId?: string;
    profile?: "cursor_review" | "codex_review" | "codex_implementation";
    clarifiedSpecRevision?: number;
    status?: "response_received" | "running";
  }
): { state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } {
  const claimed = claimFeatureSprintExecutionAttempt(state, {
    planId: input.planId,
    actionId: input.actionId ?? `${input.planId}::review-claim`,
    stateRevision: 1,
    profile: input.profile ?? "cursor_review",
    taskId: input.taskId,
    stepId: input.stepId,
    phase: "review",
    clarifiedSpecRevision: input.clarifiedSpecRevision ?? 1,
    now: "2026-07-27T18:00:00.000Z"
  });
  expect(claimed.ok).toBe(true);
  if (!claimed.ok) {
    throw new Error(claimed.error);
  }
  let nextState = claimed.state;
  const running = markFeatureSprintExecutionAttemptRunning(nextState, claimed.attempt.attemptId);
  expect(running.ok).toBe(true);
  if (!running.ok) {
    throw new Error(running.error);
  }
  nextState = running.state;
  if (input.status === "running") {
    return { state: nextState, attempt: running.attempt };
  }
  const attached = attachFeatureSprintExecutionAttemptResponse(
    nextState,
    claimed.attempt.attemptId,
    {
      ok: true,
      profile: input.profile === "codex_implementation" ? "codex_implementation" : "cursor_review",
      outputText: reviewFence("accepted", "Looks good."),
      startedAt: "2026-07-27T18:00:01.000Z",
      completedAt: "2026-07-27T18:00:02.000Z",
      runId: "run-review-1",
      resultUsability: "usable"
    }
  );
  expect(attached.ok).toBe(true);
  if (!attached.ok) {
    throw new Error(attached.error);
  }
  return { state: attached.state, attempt: attached.attempt };
}

describe("applyFeatureSprintLegalAction reviewAttemptId ownership", () => {
  it("allows legacy import when no durable review attempt is open", () => {
    const { seed, state, next, stepId } = stateExpectingImportReviewVerdict();
    if (!("action" in next)) {
      return;
    }
    const ownership = validateReviewVerdictAttemptOwnership({
      data: state,
      planId: seed.planId,
      taskId: seed.taskId,
      stepId,
      frozenSpecRevision: 1
    });
    expect(ownership.ok).toBe(true);

    const applied = applyFeatureSprintLegalAction(
      state,
      buildApplyInputFromPresentation(next, {
        type: "review_verdict",
        planId: seed.planId,
        taskId: seed.taskId,
        stepId,
        frozenSpecRevision: 1,
        text: reviewFence("accepted", "Looks good.")
      })
    );
    expect(applied.ok).toBe(true);
  });

  it("rejects omitted reviewAttemptId when an open review attempt exists", () => {
    const { seed, state, next, stepId, taskId } = stateExpectingImportReviewVerdict();
    if (!("action" in next)) {
      return;
    }
    const claimed = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId
    });
    const applied = applyFeatureSprintLegalAction(
      claimed.state,
      buildApplyInputFromPresentation(next, {
        type: "review_verdict",
        planId: seed.planId,
        taskId,
        stepId,
        frozenSpecRevision: 1,
        text: reviewFence("accepted", "Looks good.")
      })
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.error).toMatch(/durable review attempt/i);
    }
  });

  it("imports when reviewAttemptId matches a response_received review attempt", () => {
    const { seed, state, next, stepId, taskId } = stateExpectingImportReviewVerdict();
    if (!("action" in next)) {
      return;
    }
    const claimed = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId
    });
    const applied = applyFeatureSprintLegalAction(
      claimed.state,
      buildApplyInputFromPresentation(next, {
        type: "review_verdict",
        planId: seed.planId,
        taskId,
        stepId,
        frozenSpecRevision: 1,
        text: reviewFence("accepted", "Looks good."),
        reviewAttemptId: claimed.attempt.attemptId
      })
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const step = applied.state.featureSprintPlans
      .find((item) => item.id === seed.planId)!
      .steps.find((item) => item.id === stepId)!;
    expect(step.importedReviewAttemptId).toBe(claimed.attempt.attemptId);
  });

  it("rejects implementation-profile attempt ids", () => {
    const { seed, state, stepId, taskId } = stateExpectingImportReviewVerdict();
    const claimed = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId,
      profile: "codex_implementation",
      actionId: `${seed.planId}::impl-as-review`
    });
    const ownership = validateReviewVerdictAttemptOwnership({
      data: claimed.state,
      planId: seed.planId,
      taskId,
      stepId,
      frozenSpecRevision: 1,
      reviewAttemptId: claimed.attempt.attemptId
    });
    expect(ownership.ok).toBe(false);
    if (!ownership.ok) {
      expect(ownership.error).toMatch(/not a review-profile/i);
    }
  });

  it("rejects wrong revision, task, step, missing, and non-completed attempts", () => {
    const { seed, state, stepId, taskId } = stateExpectingImportReviewVerdict();
    const claimed = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId,
      clarifiedSpecRevision: 1
    });

    expect(
      validateReviewVerdictAttemptOwnership({
        data: claimed.state,
        planId: seed.planId,
        taskId,
        stepId,
        frozenSpecRevision: 2,
        reviewAttemptId: claimed.attempt.attemptId
      }).ok
    ).toBe(false);

    expect(
      validateReviewVerdictAttemptOwnership({
        data: claimed.state,
        planId: seed.planId,
        taskId: "other-task",
        stepId,
        frozenSpecRevision: 1,
        reviewAttemptId: claimed.attempt.attemptId
      }).ok
    ).toBe(false);

    expect(
      validateReviewVerdictAttemptOwnership({
        data: claimed.state,
        planId: seed.planId,
        taskId,
        stepId: "other-step",
        frozenSpecRevision: 1,
        reviewAttemptId: claimed.attempt.attemptId
      }).ok
    ).toBe(false);

    expect(
      validateReviewVerdictAttemptOwnership({
        data: claimed.state,
        planId: seed.planId,
        taskId,
        stepId,
        frozenSpecRevision: 1,
        reviewAttemptId: "missing-attempt"
      }).ok
    ).toBe(false);

    const runningOnly = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId,
      actionId: `${seed.planId}::review-running`,
      status: "running"
    });
    expect(
      validateReviewVerdictAttemptOwnership({
        data: runningOnly.state,
        planId: seed.planId,
        taskId,
        stepId,
        frozenSpecRevision: 1,
        reviewAttemptId: runningOnly.attempt.attemptId
      }).ok
    ).toBe(false);

    const reconciledOk = validateReviewVerdictAttemptOwnership({
      data: {
        ...claimed.state,
        featureSprintExecutionAttempts: (claimed.state.featureSprintExecutionAttempts ?? []).map(
          (row) =>
            row.attemptId === claimed.attempt.attemptId
              ? { ...row, status: "reconciled" as const, reconciledAt: "2026-07-27T20:11:00.000Z" }
              : row
        )
      },
      planId: seed.planId,
      taskId,
      stepId,
      frozenSpecRevision: 1,
      reviewAttemptId: claimed.attempt.attemptId
    });
    expect(reconciledOk.ok).toBe(true);
  });

  it("rejects durable review attempts missing taskId or stepId", () => {
    const { seed, state, stepId, taskId } = stateExpectingImportReviewVerdict();
    const claimed = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId
    });

    const stripField = (
      field: "taskId" | "stepId"
    ): LifeHarnessData => ({
      ...claimed.state,
      featureSprintExecutionAttempts: (claimed.state.featureSprintExecutionAttempts ?? []).map(
        (row) =>
          row.attemptId === claimed.attempt.attemptId
            ? { ...row, [field]: undefined }
            : row
      )
    });

    const missingTask = validateReviewVerdictAttemptOwnership({
      data: stripField("taskId"),
      planId: seed.planId,
      taskId,
      stepId,
      frozenSpecRevision: 1,
      reviewAttemptId: claimed.attempt.attemptId
    });
    expect(missingTask.ok).toBe(false);
    if (!missingTask.ok) {
      expect(missingTask.error).toMatch(/missing taskId/i);
    }

    const missingStep = validateReviewVerdictAttemptOwnership({
      data: stripField("stepId"),
      planId: seed.planId,
      taskId,
      stepId,
      frozenSpecRevision: 1,
      reviewAttemptId: claimed.attempt.attemptId
    });
    expect(missingStep.ok).toBe(false);
    if (!missingStep.ok) {
      expect(missingStep.error).toMatch(/missing stepId/i);
    }
  });

  it("rejects a stale prior rereview attempt after the frozen revision advances", () => {
    const { seed, state, stepId, taskId } = stateExpectingImportReviewVerdict();
    const stale = claimReviewAttempt(state, {
      planId: seed.planId,
      taskId,
      stepId,
      clarifiedSpecRevision: 1,
      actionId: `${seed.planId}::prior-rereview`
    });
    const ownership = validateReviewVerdictAttemptOwnership({
      data: stale.state,
      planId: seed.planId,
      taskId,
      stepId,
      frozenSpecRevision: 2,
      reviewAttemptId: stale.attempt.attemptId
    });
    expect(ownership.ok).toBe(false);
    if (!ownership.ok) {
      expect(ownership.error).toMatch(/revision mismatch/i);
    }
  });
});
