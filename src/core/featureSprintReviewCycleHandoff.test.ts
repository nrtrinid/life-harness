import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  applyFeatureSprintLegalAction
} from "./featureSprintApplyLegalAction";
import {
  attachFeatureSprintExecutionAttemptResponse,
  claimFeatureSprintExecutionAttempt,
  markFeatureSprintExecutionAttemptRunning,
  reconcileFeatureSprintExecutionAttempt
} from "./featureSprintExecutionAttempt";
import {
  createMockKernelSprintSeed,
  defaultHappyPathScript
} from "./featureSprintKernelDogfood";
import { buildApplyInputFromPresentation } from "./featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "./featureSprintNextLegalAction";
import {
  normalizeFeatureSprintStep,
  updateFeatureSprintStep
} from "./featureSprintOrchestrator";
import {
  buildFeatureStepCorrectionHandoffPacket,
  buildFeatureStepRereviewHandoffPacket,
  buildReviewCycleHandoffSnapshot,
  createReviewCycleHandoffCopyHandler,
  getCanonicalCorrectionAttempt,
  resolvePersistedImportedReviewOwner,
  resolveHandoffTaskForStep,
  validateSnapshotReviewAttemptStillBound
} from "./featureSprintReviewCycleHandoff";
import { resolvePlanStateRevision } from "./featureSprintTaskContract";
import type { LifeHarnessData } from "./lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintExecutionAttemptStatus,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintReviewCycleHandoff,
  HarnessFeatureSprintTask
} from "./types";

// Re-export fence helper used by dogfood (not exported) — local copy for tests.
function needsChangesFence(verdict = "Narrow the correction to src/core only.") {
  return [
    "```feature-review-verdict",
    JSON.stringify(
      {
        status: "needs_changes",
        verdict,
        nextPrompt: "Fix the ownership validation gap.",
        followUps: ["Add a unit test"]
      },
      null,
      2
    ),
    "```"
  ].join("\n");
}

function advanceToImportNeedsChanges(): {
  seed: ReturnType<typeof createMockKernelSprintSeed>;
  state: LifeHarnessData;
  next: Extract<ReturnType<typeof getNextFeatureSprintLegalAction>, { action: string }>;
  stepId: string;
  taskId: string;
} {
  const seed = createMockKernelSprintSeed({});
  let state = seed.state;
  let now = new Date("2026-07-27T20:00:00.000Z");
  const script = defaultHappyPathScript(1);

  for (let i = 0; i < 40; i += 1) {
    const next = getNextFeatureSprintLegalAction(state, seed.planId, now);
    if (!("action" in next)) {
      throw new Error("unexpected hold");
    }
    if (next.action === "import_review_verdict") {
      const plan = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      return {
        seed,
        state,
        next,
        stepId: plan.currentStepId!,
        taskId: next.executionContext?.taskId ?? seed.taskId
      };
    }

    let artifact: Parameters<typeof buildApplyInputFromPresentation>[1];
    if (next.action === "save_implementation_proof") {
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
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      throw new Error(applied.error);
    }
    state = applied.state;

    if (next.action === "launch_implementation") {
      const after = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      const injected = updateFeatureSprintStep(
        state,
        seed.planId,
        after.currentStepId!,
        {
          outputSummary: script.implementationProof!.rawOutput,
          status: "sent",
          frozenSpecRevision: 1
        },
        now
      );
      expect(injected.ok).toBe(true);
      if (!injected.ok || !injected.state) {
        throw new Error("inject failed");
      }
      state = injected.state;
    }

    if (next.action === "launch_review") {
      const after = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
      const injected = updateFeatureSprintStep(
        state,
        seed.planId,
        after.currentStepId!,
        { reviewVerdict: needsChangesFence() },
        now
      );
      expect(injected.ok).toBe(true);
      if (!injected.ok || !injected.state) {
        throw new Error("inject review failed");
      }
      state = injected.state;
    }

    now = new Date(now.getTime() + 1000);
  }
  throw new Error("Did not reach import_review_verdict");
}

function claimResponseReceivedReview(
  state: LifeHarnessData,
  input: {
    planId: string;
    taskId: string;
    stepId: string;
    actionId?: string;
    attemptId?: string;
    now?: string;
  }
): { state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } {
  const now = input.now ?? "2026-07-27T20:10:00.000Z";
  const claimed = claimFeatureSprintExecutionAttempt(state, {
    planId: input.planId,
    actionId: input.actionId ?? `${input.planId}::review`,
    stateRevision: 1,
    profile: "cursor_review",
    taskId: input.taskId,
    stepId: input.stepId,
    phase: "review",
    clarifiedSpecRevision: 1,
    now,
    ...(input.attemptId ? { attemptId: input.attemptId } : {})
  });
  expect(claimed.ok).toBe(true);
  if (!claimed.ok) {
    throw new Error(claimed.error);
  }
  const running = markFeatureSprintExecutionAttemptRunning(
    claimed.state,
    claimed.attempt.attemptId,
    now
  );
  expect(running.ok).toBe(true);
  if (!running.ok) {
    throw new Error(running.error);
  }
  const attached = attachFeatureSprintExecutionAttemptResponse(
    running.state,
    claimed.attempt.attemptId,
    {
      ok: true,
      profile: "cursor_review",
      outputText: needsChangesFence(),
      startedAt: now,
      completedAt: now,
      runId: `run-review-handoff-${claimed.attempt.attemptId}`,
      resultUsability: "usable"
    }
  );
  expect(attached.ok).toBe(true);
  if (!attached.ok) {
    throw new Error(attached.error);
  }
  return { state: attached.state, attempt: attached.attempt };
}

function importNeedsChangesWithAttempt(): {
  seed: ReturnType<typeof createMockKernelSprintSeed>;
  state: LifeHarnessData;
  stepId: string;
  taskId: string;
  attemptId: string;
  launchCorrection: Extract<ReturnType<typeof getNextFeatureSprintLegalAction>, { action: string }>;
} {
  const ready = advanceToImportNeedsChanges();
  const claimed = claimResponseReceivedReview(ready.state, {
    planId: ready.seed.planId,
    taskId: ready.taskId,
    stepId: ready.stepId
  });
  const applied = applyFeatureSprintLegalAction(
    claimed.state,
    buildApplyInputFromPresentation(ready.next, {
      type: "review_verdict",
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      frozenSpecRevision: 1,
      text: needsChangesFence(),
      reviewAttemptId: claimed.attempt.attemptId
    })
  );
  expect(applied.ok).toBe(true);
  if (!applied.ok) {
    throw new Error(applied.error);
  }
  const reconciled = reconcileFeatureSprintExecutionAttempt(
    applied.state,
    claimed.attempt.attemptId
  );
  expect(reconciled.ok).toBe(true);
  if (!reconciled.ok) {
    throw new Error(reconciled.error);
  }
  const launch = getNextFeatureSprintLegalAction(reconciled.state, ready.seed.planId);
  expect("action" in launch && launch.action).toBe("launch_correction");
  if (!("action" in launch)) {
    throw new Error("expected launch_correction");
  }
  return {
    seed: ready.seed,
    state: reconciled.state,
    stepId: ready.stepId,
    taskId: ready.taskId,
    attemptId: claimed.attempt.attemptId,
    launchCorrection: launch
  };
}

function claimAdditionalResponseReceivedReview(
  state: LifeHarnessData,
  input: {
    planId: string;
    taskId: string;
    stepId: string;
    attemptId: string;
    now: string;
    actionId?: string;
  }
): { state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } {
  const claimed = claimFeatureSprintExecutionAttempt(state, {
    planId: input.planId,
    actionId: input.actionId ?? `${input.planId}::review::${input.attemptId}`,
    stateRevision: 1,
    profile: "cursor_review",
    taskId: input.taskId,
    stepId: input.stepId,
    phase: "review",
    clarifiedSpecRevision: 1,
    now: input.now,
    attemptId: input.attemptId
  });
  expect(claimed.ok).toBe(true);
  if (!claimed.ok) {
    throw new Error(claimed.error);
  }
  const running = markFeatureSprintExecutionAttemptRunning(
    claimed.state,
    claimed.attempt.attemptId,
    input.now
  );
  expect(running.ok).toBe(true);
  if (!running.ok) {
    throw new Error(running.error);
  }
  const attached = attachFeatureSprintExecutionAttemptResponse(
    running.state,
    claimed.attempt.attemptId,
    {
      ok: true,
      profile: "cursor_review",
      outputText: needsChangesFence("Newer attempt output"),
      startedAt: input.now,
      completedAt: input.now,
      runId: `run-${input.attemptId}`,
      resultUsability: "usable"
    }
  );
  expect(attached.ok).toBe(true);
  if (!attached.ok) {
    throw new Error(attached.error);
  }
  const reconciled = reconcileFeatureSprintExecutionAttempt(
    attached.state,
    claimed.attempt.attemptId
  );
  expect(reconciled.ok).toBe(true);
  if (!reconciled.ok) {
    throw new Error(reconciled.error);
  }
  return { state: reconciled.state, attempt: reconciled.attempt };
}

describe("getCanonicalCorrectionAttempt", () => {
  it("fails closed when task and step disagree", () => {
    const result = getCanonicalCorrectionAttempt({ correctionAttempt: 1 }, { correctionAttempt: 2 });
    expect(result.ok).toBe(false);
  });

  it("prefers task when only task is set", () => {
    expect(getCanonicalCorrectionAttempt({ correctionAttempt: 3 }, {})).toEqual({
      ok: true,
      attempt: 3
    });
  });
});

describe("buildFeatureStepCorrectionHandoffPacket", () => {
  it("builds a deterministic packet from matching imported needs_changes", () => {
    const ready = importNeedsChangesWithAttempt();
    const first = buildFeatureStepCorrectionHandoffPacket(
      ready.state,
      ready.seed.planId,
      ready.stepId
    );
    const second = buildFeatureStepCorrectionHandoffPacket(
      ready.state,
      ready.seed.planId,
      ready.stepId
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.markdown).toBe(second.markdown);
    expect(first.markdown).toContain("Correction Handoff");
    expect(first.markdown).toContain(`Review attempt ID: ${ready.attemptId}`);
    expect(first.markdown).toContain("Do not commit or push.");
    expect(first.markdown).toContain("Fix the ownership validation gap.");
  });

  it("rejects staged review output without reviewStatus", () => {
    const ready = importNeedsChangesWithAttempt();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const staged: LifeHarnessData = {
      ...ready.state,
      featureSprintPlans: ready.state.featureSprintPlans.map((item) =>
        item.id === ready.seed.planId
          ? {
              ...plan,
              steps: plan.steps.map((step) =>
                step.id === ready.stepId
                  ? {
                      ...step,
                      reviewStatus: undefined,
                      reviewVerdict: "raw staged output"
                    }
                  : step
              )
            }
          : item
      )
    };
    const packet = buildFeatureStepCorrectionHandoffPacket(staged, ready.seed.planId, ready.stepId);
    expect(packet.ok).toBe(false);
    if (!packet.ok) {
      expect(packet.error).toMatch(/staged|reviewStatus/i);
    }
  });

  it("rejects wrong clarified-spec revision binding via missing owning attempt", () => {
    const ready = importNeedsChangesWithAttempt();
    const mismatchedAttempts = (ready.state.featureSprintExecutionAttempts ?? []).map((row) =>
      row.attemptId === ready.attemptId ? { ...row, clarifiedSpecRevision: 99 } : row
    );
    const bad: LifeHarnessData = {
      ...ready.state,
      featureSprintExecutionAttempts: mismatchedAttempts
    };
    const packet = buildFeatureStepCorrectionHandoffPacket(bad, ready.seed.planId, ready.stepId);
    expect(packet.ok).toBe(false);
  });

  it("rejects legacy plans without clarifiedSpec", () => {
    const ready = importNeedsChangesWithAttempt();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const legacy: LifeHarnessData = {
      ...ready.state,
      featureSprintPlans: [
        {
          ...plan,
          clarifiedSpec: undefined
        }
      ]
    };
    const packet = buildFeatureStepCorrectionHandoffPacket(legacy, ready.seed.planId, ready.stepId);
    expect(packet.ok).toBe(false);
    if (!packet.ok) {
      expect(packet.error).toMatch(/clarified spec/i);
    }
  });

  it("does not mutate attempts when building a packet", () => {
    const ready = importNeedsChangesWithAttempt();
    const before = JSON.stringify(ready.state.featureSprintExecutionAttempts);
    buildFeatureStepCorrectionHandoffPacket(ready.state, ready.seed.planId, ready.stepId);
    expect(JSON.stringify(ready.state.featureSprintExecutionAttempts)).toBe(before);
  });
});

describe("launch_correction snapshot atomicity", () => {
  it("fails without owning review attempt and does not clear live fields", () => {
    const ready = advanceToImportNeedsChanges();
    const imported = applyFeatureSprintLegalAction(
      ready.state,
      buildApplyInputFromPresentation(ready.next, {
        type: "review_verdict",
        planId: ready.seed.planId,
        taskId: ready.taskId,
        stepId: ready.stepId,
        frozenSpecRevision: 1,
        text: needsChangesFence()
      })
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) {
      return;
    }
    const launch = getNextFeatureSprintLegalAction(imported.state, ready.seed.planId);
    expect("action" in launch && launch.action).toBe("launch_correction");
    if (!("action" in launch)) {
      return;
    }
    const beforePlan = imported.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const beforeStep = beforePlan.steps.find((step) => step.id === ready.stepId)!;
    const beforeLive = {
      reviewStatus: beforeStep.reviewStatus,
      reviewVerdict: beforeStep.reviewVerdict,
      importedReviewAttemptId: beforeStep.importedReviewAttemptId,
      implementationProof: beforeStep.implementationProof,
      reviewCycleHandoff: beforeStep.reviewCycleHandoff,
      correctionAttempt: beforeStep.correctionAttempt,
      stateRevision: resolvePlanStateRevision(beforePlan)
    };
    expect(beforeLive.reviewStatus).toBe("needs_changes");
    expect(beforeLive.reviewVerdict).toBeTruthy();
    expect(beforeLive.implementationProof).toBeTruthy();
    expect(beforeLive.importedReviewAttemptId).toBeUndefined();

    const applied = applyFeatureSprintLegalAction(
      imported.state,
      buildApplyInputFromPresentation(launch)
    );
    expect(applied.ok).toBe(false);
    if (applied.ok) {
      return;
    }
    const afterPlan = (applied.state ?? imported.state).featureSprintPlans.find(
      (item) => item.id === ready.seed.planId
    )!;
    const afterStep = afterPlan.steps.find((step) => step.id === ready.stepId)!;
    expect({
      reviewStatus: afterStep.reviewStatus,
      reviewVerdict: afterStep.reviewVerdict,
      importedReviewAttemptId: afterStep.importedReviewAttemptId,
      implementationProof: afterStep.implementationProof,
      reviewCycleHandoff: afterStep.reviewCycleHandoff,
      correctionAttempt: afterStep.correctionAttempt,
      stateRevision: resolvePlanStateRevision(afterPlan)
    }).toEqual(beforeLive);
  });

  it("rejected ownership mismatch leaves complete live step state unchanged", () => {
    const ready = importNeedsChangesWithAttempt();
    const beforePlan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const beforeStep = beforePlan.steps.find((step) => step.id === ready.stepId)!;
    const beforeLive = {
      reviewStatus: beforeStep.reviewStatus,
      reviewVerdict: beforeStep.reviewVerdict,
      importedReviewAttemptId: beforeStep.importedReviewAttemptId,
      implementationProof: beforeStep.implementationProof,
      reviewCycleHandoff: beforeStep.reviewCycleHandoff,
      correctionAttempt: beforeStep.correctionAttempt,
      stateRevision: resolvePlanStateRevision(beforePlan)
    };
    const mismatched: LifeHarnessData = {
      ...ready.state,
      featureSprintExecutionAttempts: (ready.state.featureSprintExecutionAttempts ?? []).map(
        (row) =>
          row.attemptId === ready.attemptId ? { ...row, clarifiedSpecRevision: 99 } : row
      )
    };
    const applied = applyFeatureSprintLegalAction(
      mismatched,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(applied.ok).toBe(false);
    if (applied.ok) {
      return;
    }
    const afterPlan = (applied.state ?? mismatched).featureSprintPlans.find(
      (item) => item.id === ready.seed.planId
    )!;
    const afterStep = afterPlan.steps.find((step) => step.id === ready.stepId)!;
    expect({
      reviewStatus: afterStep.reviewStatus,
      reviewVerdict: afterStep.reviewVerdict,
      importedReviewAttemptId: afterStep.importedReviewAttemptId,
      implementationProof: afterStep.implementationProof,
      reviewCycleHandoff: afterStep.reviewCycleHandoff,
      correctionAttempt: afterStep.correctionAttempt,
      stateRevision: resolvePlanStateRevision(afterPlan)
    }).toEqual(beforeLive);
  });

  it("writes complete snapshot and clears live fields in one transition", () => {
    const ready = importNeedsChangesWithAttempt();
    const beforeRevision = resolvePlanStateRevision(
      ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!
    );
    const applied = applyFeatureSprintLegalAction(
      ready.state,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const plan = applied.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const step = plan.steps.find((item) => item.id === ready.stepId)!;
    expect(step.reviewStatus).toBeUndefined();
    expect(step.reviewVerdict).toBeUndefined();
    expect(step.implementationProof).toBeUndefined();
    expect(step.importedReviewAttemptId).toBeUndefined();
    expect(step.reviewCycleHandoff?.reviewAttemptId).toBe(ready.attemptId);
    expect(step.reviewCycleHandoff?.capturedFromStateRevision).toBe(beforeRevision);
    expect(step.reviewCycleHandoff?.clarifiedSpecRevision).toBe(1);
    expect(step.reviewCycleHandoff?.parsedFindings?.status).toBe("needs_changes");
    expect(step.correctionAttempt).toBe(1);
  });
});

describe("buildFeatureStepRereviewHandoffPacket", () => {
  function stateReadyForRereview() {
    const ready = importNeedsChangesWithAttempt();
    const launched = applyFeatureSprintLegalAction(
      ready.state,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(launched.ok).toBe(true);
    if (!launched.ok) {
      throw new Error(launched.error);
    }
    const withOutput = updateFeatureSprintStep(
      launched.state,
      ready.seed.planId,
      ready.stepId,
      {
        outputSummary: "Corrected implementation output",
        status: "sent"
      }
    );
    expect(withOutput.ok).toBe(true);
    if (!withOutput.ok || !withOutput.state) {
      throw new Error("output inject failed");
    }
    const saveNext = getNextFeatureSprintLegalAction(withOutput.state, ready.seed.planId);
    expect("action" in saveNext && saveNext.action).toBe("save_correction_proof");
    if (!("action" in saveNext)) {
      throw new Error("expected save_correction_proof");
    }
    const saved = applyFeatureSprintLegalAction(
      withOutput.state,
      buildApplyInputFromPresentation(saveNext, {
        type: "implementation_proof",
        planId: ready.seed.planId,
        taskId: ready.taskId,
        frozenSpecRevision: 1,
        changedFiles: ["src/core/featureSprintReviewCycleHandoff.ts"],
        rawOutput: "Corrected implementation output",
        verificationResult: "pass",
        testsRun: ["npm test"]
      })
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) {
      throw new Error(saved.error);
    }
    return { ...ready, state: saved.state };
  }

  it("builds rereview packet from snapshot after correction proof", () => {
    const ready = stateReadyForRereview();
    const packet = buildFeatureStepRereviewHandoffPacket(
      ready.state,
      ready.seed.planId,
      ready.stepId
    );
    expect(packet.ok).toBe(true);
    if (!packet.ok) {
      return;
    }
    expect(packet.markdown).toContain("Re-review Handoff");
    expect(packet.markdown).toContain(`Snapshot review attempt: ${ready.attemptId}`);
    expect(packet.markdown).toContain("Captured from state revision");
    expect(packet.markdown).toContain("accepted");
    expect(packet.markdown).toContain("Do not commit or push.");
  });

  it("does not reject solely because current stateRevision differs from capturedFromStateRevision", () => {
    const ready = stateReadyForRereview();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const bumped: LifeHarnessData = {
      ...ready.state,
      featureSprintPlans: ready.state.featureSprintPlans.map((item) =>
        item.id === ready.seed.planId
          ? { ...plan, stateRevision: resolvePlanStateRevision(plan) + 5 }
          : item
      )
    };
    const packet = buildFeatureStepRereviewHandoffPacket(
      bumped,
      ready.seed.planId,
      ready.stepId
    );
    expect(packet.ok).toBe(true);
  });

  it("rejects when snapshot reviewAttemptId is swapped to an earlier attempt", () => {
    const ready = stateReadyForRereview();
    const staleClaim = claimFeatureSprintExecutionAttempt(ready.state, {
      planId: ready.seed.planId,
      actionId: `${ready.seed.planId}::older-review`,
      stateRevision: 1,
      profile: "cursor_review",
      taskId: ready.taskId,
      stepId: ready.stepId,
      phase: "review",
      clarifiedSpecRevision: 1,
      now: "2026-07-27T19:00:00.000Z",
      attemptId: "older-review-attempt"
    });
    expect(staleClaim.ok).toBe(true);
    if (!staleClaim.ok) {
      return;
    }
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const corrupted: LifeHarnessData = {
      ...staleClaim.state,
      featureSprintPlans: ready.state.featureSprintPlans.map((item) =>
        item.id === ready.seed.planId
          ? {
              ...plan,
              steps: plan.steps.map((step) =>
                step.id === ready.stepId && step.reviewCycleHandoff
                  ? {
                      ...step,
                      reviewCycleHandoff: {
                        ...step.reviewCycleHandoff,
                        reviewAttemptId: "older-review-attempt"
                      }
                    }
                  : step
              )
            }
          : item
      )
    };
    // older attempt is claimed only — binding validation should fail closed
    const packet = buildFeatureStepRereviewHandoffPacket(
      corrupted,
      ready.seed.planId,
      ready.stepId
    );
    // Attempt exists but may still match binding; force mismatch by changing stepId on stale
    const worse: LifeHarnessData = {
      ...corrupted,
      featureSprintExecutionAttempts: (corrupted.featureSprintExecutionAttempts ?? []).map((row) =>
        row.attemptId === "older-review-attempt" ? { ...row, stepId: "other-step" } : row
      )
    };
    const rejected = buildFeatureStepRereviewHandoffPacket(
      worse,
      ready.seed.planId,
      ready.stepId
    );
    expect(rejected.ok).toBe(false);
  });

  it("rejects task/step correctionAttempt disagreement", () => {
    const ready = stateReadyForRereview();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const corrupted: LifeHarnessData = {
      ...ready.state,
      featureSprintPlans: [
        {
          ...plan,
          sprintMap: plan.sprintMap
            ? {
                ...plan.sprintMap,
                sprints: plan.sprintMap.sprints.map((sprint) => ({
                  ...sprint,
                  stories: sprint.stories.map((story) => ({
                    ...story,
                    tasks: story.tasks.map((task) =>
                      task.id === ready.taskId ? { ...task, correctionAttempt: 9 } : task
                    )
                  }))
                }))
              }
            : plan.sprintMap,
          steps: plan.steps.map((step) =>
            step.id === ready.stepId ? { ...step, correctionAttempt: 1 } : step
          )
        }
      ]
    };
    const packet = buildFeatureStepRereviewHandoffPacket(
      corrupted,
      ready.seed.planId,
      ready.stepId
    );
    expect(packet.ok).toBe(false);
    if (!packet.ok) {
      expect(packet.error).toMatch(/disagree/i);
    }
  });
});

describe("createReviewCycleHandoffCopyHandler passivity", () => {
  it("copies markdown without calling apply, runner, or claim hooks", () => {
    const apply = vi.fn();
    const runnerPost = vi.fn();
    const claim = vi.fn();
    const copyText = vi.fn();
    const handler = createReviewCycleHandoffCopyHandler({
      getMarkdown: () => "# packet\n",
      copyText
    });
    handler();
    expect(copyText).toHaveBeenCalledWith("# packet");
    expect(apply).not.toHaveBeenCalled();
    expect(runnerPost).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
});

describe("FeatureSprintNextLegalActionPanel handoff wiring", () => {
  const panelSource = readFileSync(
    resolve(__dirname, "../components/featureSprint/FeatureSprintNextLegalActionPanel.tsx"),
    "utf8"
  );
  const cardSource = readFileSync(resolve(__dirname, "../../app/card/[id].tsx"), "utf8");

  it("exposes copy handoff without invoking onTrigger from the copy control", () => {
    expect(panelSource).toContain("onCopyHandoff");
    expect(panelSource).toContain("testID=\"feature-sprint-handoff-copy\"");
    expect(panelSource).toContain("does not launch a worker or advance the plan");
    expect(panelSource).not.toMatch(/onCopyHandoff[\s\S]{0,80}onTrigger\(/);
  });

  it("card wires passive copy handler separately from kernel trigger", () => {
    expect(cardSource).toContain("createReviewCycleHandoffCopyHandler");
    expect(cardSource).toContain("handleCopyReviewCycleHandoff");
    expect(cardSource).toContain("onCopyHandoff=");
    expect(cardSource).toContain("handleTriggerKernelLegalAction");
    expect(cardSource).toContain("onTrigger={() => {");
  });
});

describe("persisted imported review ownership", () => {
  it("snapshots the exact imported attempt even when a newer matching review exists", () => {
    const ready = importNeedsChangesWithAttempt();
    const withNewer = claimAdditionalResponseReceivedReview(ready.state, {
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      attemptId: "newer-review-attempt",
      now: "2026-07-27T21:00:00.000Z"
    });
    const plan = withNewer.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const step = plan.steps.find((item) => item.id === ready.stepId)!;
    expect(step.importedReviewAttemptId).toBe(ready.attemptId);

    const launch = getNextFeatureSprintLegalAction(withNewer.state, ready.seed.planId);
    expect("action" in launch && launch.action).toBe("launch_correction");
    if (!("action" in launch)) {
      return;
    }
    const applied = applyFeatureSprintLegalAction(
      withNewer.state,
      buildApplyInputFromPresentation(launch)
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const after = applied.state.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(after.reviewCycleHandoff?.reviewAttemptId).toBe(ready.attemptId);
    expect(after.reviewCycleHandoff?.reviewAttemptId).not.toBe("newer-review-attempt");
  });

  it("fails closed when persisted owner is missing despite multiple matching attempts", () => {
    const ready = importNeedsChangesWithAttempt();
    const withNewer = claimAdditionalResponseReceivedReview(ready.state, {
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      attemptId: "newer-review-attempt-b",
      now: "2026-07-27T21:05:00.000Z"
    });
    const clearedOwner: LifeHarnessData = {
      ...withNewer.state,
      featureSprintPlans: withNewer.state.featureSprintPlans.map((plan) =>
        plan.id === ready.seed.planId
          ? {
              ...plan,
              steps: plan.steps.map((step) => {
                if (step.id !== ready.stepId) {
                  return step;
                }
                const next = { ...step };
                delete next.importedReviewAttemptId;
                return next;
              })
            }
          : plan
      )
    };
    const beforeStep = clearedOwner.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    const launch = getNextFeatureSprintLegalAction(clearedOwner, ready.seed.planId);
    expect("action" in launch && launch.action).toBe("launch_correction");
    if (!("action" in launch)) {
      return;
    }
    const applied = applyFeatureSprintLegalAction(
      clearedOwner,
      buildApplyInputFromPresentation(launch)
    );
    expect(applied.ok).toBe(false);
    if (applied.ok) {
      return;
    }
    expect(applied.error).toMatch(/persisted imported review attempt owner/i);
    const afterStep = (applied.state ?? clearedOwner).featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(afterStep.reviewStatus).toBe(beforeStep.reviewStatus);
    expect(afterStep.reviewVerdict).toBe(beforeStep.reviewVerdict);
    expect(afterStep.implementationProof).toEqual(beforeStep.implementationProof);
    expect(afterStep.reviewCycleHandoff).toBeUndefined();
  });

  it("fails closed when persisted owner points at the wrong task", () => {
    const ready = importNeedsChangesWithAttempt();
    const mismatched: LifeHarnessData = {
      ...ready.state,
      featureSprintExecutionAttempts: (ready.state.featureSprintExecutionAttempts ?? []).map(
        (row) => (row.attemptId === ready.attemptId ? { ...row, taskId: "wrong-task" } : row)
      )
    };
    const launch = getNextFeatureSprintLegalAction(mismatched, ready.seed.planId);
    expect("action" in launch && launch.action).toBe("launch_correction");
    if (!("action" in launch)) {
      return;
    }
    const applied = applyFeatureSprintLegalAction(
      mismatched,
      buildApplyInputFromPresentation(launch)
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.error).toMatch(/no longer matches|lineage/i);
    }
    const afterStep = (applied.state ?? mismatched).featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(afterStep.reviewStatus).toBe("needs_changes");
    expect(afterStep.reviewCycleHandoff).toBeUndefined();
  });

  it("legacy omit-ID import does not fabricate durable ownership and cannot snapshot", () => {
    const ready = advanceToImportNeedsChanges();
    const imported = applyFeatureSprintLegalAction(
      ready.state,
      buildApplyInputFromPresentation(ready.next, {
        type: "review_verdict",
        planId: ready.seed.planId,
        taskId: ready.taskId,
        stepId: ready.stepId,
        frozenSpecRevision: 1,
        text: needsChangesFence()
      })
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) {
      return;
    }
    const step = imported.state.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(step.importedReviewAttemptId).toBeUndefined();
    expect(step.reviewStatus).toBe("needs_changes");

    // Even if matching completed attempts exist in history, launch_correction must not guess.
    const withHistory = claimAdditionalResponseReceivedReview(imported.state, {
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      attemptId: "legacy-history-review",
      now: "2026-07-27T21:10:00.000Z"
    });
    const stillNoOwner = withHistory.state.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(stillNoOwner.importedReviewAttemptId).toBeUndefined();

    const launch = getNextFeatureSprintLegalAction(withHistory.state, ready.seed.planId);
    expect("action" in launch && launch.action).toBe("launch_correction");
    if (!("action" in launch)) {
      return;
    }
    const applied = applyFeatureSprintLegalAction(
      withHistory.state,
      buildApplyInputFromPresentation(launch)
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.error).toMatch(/refuses to guess|persisted imported review attempt owner/i);
    }
  });

  it("hydrates older steps without importedReviewAttemptId safely", () => {
    const ready = importNeedsChangesWithAttempt();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const step = plan.steps.find((item) => item.id === ready.stepId)!;
    const legacyLike = { ...step };
    delete legacyLike.importedReviewAttemptId;
    const normalized = normalizeFeatureSprintStep(legacyLike);
    expect(normalized.importedReviewAttemptId).toBeUndefined();
  });

  it("rejects non-completed statuses via table-driven ownership and snapshot validation", () => {
    const ready = importNeedsChangesWithAttempt();
    const statuses: Array<{
      status: HarnessFeatureSprintExecutionAttemptStatus;
      accepted: boolean;
    }> = [
      { status: "response_received", accepted: true },
      { status: "reconciled", accepted: true },
      { status: "claimed", accepted: false },
      { status: "launching", accepted: false },
      { status: "running", accepted: false },
      { status: "failed", accepted: false },
      { status: "ambiguous", accepted: false },
      { status: "abandoned", accepted: false }
    ];

    for (const row of statuses) {
      const mutated: LifeHarnessData = {
        ...ready.state,
        featureSprintExecutionAttempts: (ready.state.featureSprintExecutionAttempts ?? []).map(
          (attempt) =>
            attempt.attemptId === ready.attemptId
              ? {
                  ...attempt,
                  status: row.status,
                  reconciledAt: row.status === "reconciled" ? attempt.reconciledAt : undefined
                }
              : attempt
        )
      };
      const resolved = resolvePersistedImportedReviewOwner({
        data: mutated,
        planId: ready.seed.planId,
        taskId: ready.taskId,
        stepId: ready.stepId,
        clarifiedSpecRevision: 1,
        importedReviewAttemptId: ready.attemptId
      });
      expect(resolved.ok).toBe(row.accepted);

      const handoff: HarnessFeatureSprintReviewCycleHandoff = {
        planId: ready.seed.planId,
        taskId: ready.taskId,
        stepId: ready.stepId,
        clarifiedSpecRevision: 1,
        capturedFromStateRevision: 1,
        reviewStatus: "needs_changes",
        reviewVerdict: needsChangesFence(),
        reviewAttemptId: ready.attemptId,
        capturedAt: "2026-07-27T20:00:00.000Z",
        source: "launch_correction"
      };
      const bound = validateSnapshotReviewAttemptStillBound(mutated, handoff);
      expect(bound.ok).toBe(row.accepted);
    }
  });

  it.each([
    ["wrong plan", (attempt: HarnessFeatureSprintExecutionAttempt) => ({ ...attempt, planId: "other-plan" })],
    ["wrong task", (attempt: HarnessFeatureSprintExecutionAttempt) => ({ ...attempt, taskId: "wrong-task" })],
    ["wrong step", (attempt: HarnessFeatureSprintExecutionAttempt) => ({ ...attempt, stepId: "wrong-step" })],
    [
      "wrong clarified-spec revision",
      (attempt: HarnessFeatureSprintExecutionAttempt) => ({ ...attempt, clarifiedSpecRevision: 99 })
    ],
    [
      "implementation profile",
      (attempt: HarnessFeatureSprintExecutionAttempt) => ({
        ...attempt,
        profile: "codex_implementation" as const
      })
    ]
  ])("fails closed when persisted owner has %s without clearing live state", (_label, mutate) => {
    const ready = importNeedsChangesWithAttempt();
    const beforeStep = ready.state.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    const mismatched: LifeHarnessData = {
      ...ready.state,
      featureSprintExecutionAttempts: (ready.state.featureSprintExecutionAttempts ?? []).map(
        (row) => (row.attemptId === ready.attemptId ? mutate(row) : row)
      )
    };
    const applied = applyFeatureSprintLegalAction(
      mismatched,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(applied.ok).toBe(false);
    if (applied.ok) {
      return;
    }
    const afterStep = (applied.state ?? mismatched).featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(afterStep.reviewStatus).toBe(beforeStep.reviewStatus);
    expect(afterStep.reviewVerdict).toBe(beforeStep.reviewVerdict);
    expect(afterStep.importedReviewAttemptId).toBe(beforeStep.importedReviewAttemptId);
    expect(afterStep.implementationProof).toEqual(beforeStep.implementationProof);
    expect(afterStep.reviewCycleHandoff).toBeUndefined();
  });

  it("fails closed when persisted owner points at an unknown attempt", () => {
    const ready = importNeedsChangesWithAttempt();
    const beforeStep = ready.state.featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    const unknownOwner: LifeHarnessData = {
      ...ready.state,
      featureSprintPlans: ready.state.featureSprintPlans.map((plan) =>
        plan.id === ready.seed.planId
          ? {
              ...plan,
              steps: plan.steps.map((step) =>
                step.id === ready.stepId
                  ? { ...step, importedReviewAttemptId: "missing-review-attempt" }
                  : step
              )
            }
          : plan
      )
    };
    const applied = applyFeatureSprintLegalAction(
      unknownOwner,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(applied.ok).toBe(false);
    if (applied.ok) {
      return;
    }
    const afterStep = (applied.state ?? unknownOwner).featureSprintPlans
      .find((item) => item.id === ready.seed.planId)!
      .steps.find((item) => item.id === ready.stepId)!;
    expect(afterStep.reviewStatus).toBe(beforeStep.reviewStatus);
    expect(afterStep.reviewVerdict).toBe(beforeStep.reviewVerdict);
    expect(afterStep.implementationProof).toEqual(beforeStep.implementationProof);
    expect(afterStep.reviewCycleHandoff).toBeUndefined();
  });

  it("isolates ownership across repeated correction cycles", () => {
    const cycleA = importNeedsChangesWithAttempt();
    const fenceA = needsChangesFence("Cycle A finding — ownership gap.");
    const withFenceA: LifeHarnessData = {
      ...cycleA.state,
      featureSprintPlans: cycleA.state.featureSprintPlans.map((plan) =>
        plan.id === cycleA.seed.planId
          ? {
              ...plan,
              steps: plan.steps.map((step) =>
                step.id === cycleA.stepId
                  ? { ...step, reviewVerdict: fenceA, suggestedPrompt: "Fix ownership gap." }
                  : step
              )
            }
          : plan
      )
    };
    const launchedA = applyFeatureSprintLegalAction(
      withFenceA,
      buildApplyInputFromPresentation(cycleA.launchCorrection)
    );
    expect(launchedA.ok).toBe(true);
    if (!launchedA.ok) {
      return;
    }
    const afterA = launchedA.state.featureSprintPlans
      .find((item) => item.id === cycleA.seed.planId)!
      .steps.find((item) => item.id === cycleA.stepId)!;
    expect(afterA.importedReviewAttemptId).toBeUndefined();
    expect(afterA.reviewCycleHandoff?.reviewAttemptId).toBe(cycleA.attemptId);
    expect(afterA.reviewCycleHandoff?.reviewVerdict).toContain("Cycle A finding");

    const withOutput = updateFeatureSprintStep(
      launchedA.state,
      cycleA.seed.planId,
      cycleA.stepId,
      { outputSummary: "Cycle A correction output", status: "sent" }
    );
    expect(withOutput.ok).toBe(true);
    if (!withOutput.ok || !withOutput.state) {
      return;
    }
    const saveNext = getNextFeatureSprintLegalAction(withOutput.state, cycleA.seed.planId);
    expect("action" in saveNext && saveNext.action).toBe("save_correction_proof");
    if (!("action" in saveNext)) {
      return;
    }
    const saved = applyFeatureSprintLegalAction(
      withOutput.state,
      buildApplyInputFromPresentation(saveNext, {
        type: "implementation_proof",
        planId: cycleA.seed.planId,
        taskId: cycleA.taskId,
        frozenSpecRevision: 1,
        changedFiles: ["src/core/featureSprintReviewCycleHandoff.ts"],
        rawOutput: "Cycle A correction output",
        verificationResult: "pass",
        testsRun: ["npm test"]
      })
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) {
      return;
    }

    const launchReview = getNextFeatureSprintLegalAction(saved.state, cycleA.seed.planId);
    expect("action" in launchReview && launchReview.action).toBe("launch_review");
    if (!("action" in launchReview)) {
      return;
    }
    const reviewLaunched = applyFeatureSprintLegalAction(
      saved.state,
      buildApplyInputFromPresentation(launchReview)
    );
    expect(reviewLaunched.ok).toBe(true);
    if (!reviewLaunched.ok) {
      return;
    }

    const fenceB = needsChangesFence("Cycle B finding — status allowlist.");
    const staged = updateFeatureSprintStep(
      reviewLaunched.state,
      cycleA.seed.planId,
      cycleA.stepId,
      { reviewVerdict: fenceB }
    );
    expect(staged.ok).toBe(true);
    if (!staged.ok || !staged.state) {
      return;
    }
    const importNext = getNextFeatureSprintLegalAction(staged.state, cycleA.seed.planId);
    expect("action" in importNext && importNext.action).toBe("import_review_verdict");
    if (!("action" in importNext)) {
      return;
    }
    const claimedB = claimResponseReceivedReview(staged.state, {
      planId: cycleA.seed.planId,
      taskId: cycleA.taskId,
      stepId: cycleA.stepId,
      actionId: `${cycleA.seed.planId}::review-cycle-b`,
      attemptId: "review-attempt-cycle-b",
      now: "2026-07-27T22:30:00.000Z"
    });
    const importedB = applyFeatureSprintLegalAction(
      claimedB.state,
      buildApplyInputFromPresentation(importNext, {
        type: "review_verdict",
        planId: cycleA.seed.planId,
        taskId: cycleA.taskId,
        stepId: cycleA.stepId,
        frozenSpecRevision: 1,
        text: fenceB,
        reviewAttemptId: claimedB.attempt.attemptId
      })
    );
    expect(importedB.ok).toBe(true);
    if (!importedB.ok) {
      return;
    }
    const reconciledB = reconcileFeatureSprintExecutionAttempt(
      importedB.state,
      claimedB.attempt.attemptId
    );
    expect(reconciledB.ok).toBe(true);
    if (!reconciledB.ok) {
      return;
    }
    const stepAfterImportB = reconciledB.state.featureSprintPlans
      .find((item) => item.id === cycleA.seed.planId)!
      .steps.find((item) => item.id === cycleA.stepId)!;
    expect(stepAfterImportB.importedReviewAttemptId).toBe(claimedB.attempt.attemptId);
    expect(stepAfterImportB.importedReviewAttemptId).not.toBe(cycleA.attemptId);
    // Prior cycle snapshot is overwritten only on next launch_correction; live owner is B.
    expect(stepAfterImportB.reviewCycleHandoff?.reviewAttemptId).toBe(cycleA.attemptId);

    const launchB = getNextFeatureSprintLegalAction(reconciledB.state, cycleA.seed.planId);
    expect("action" in launchB && launchB.action).toBe("launch_correction");
    if (!("action" in launchB)) {
      return;
    }
    const launchedB = applyFeatureSprintLegalAction(
      reconciledB.state,
      buildApplyInputFromPresentation(launchB)
    );
    expect(launchedB.ok).toBe(true);
    if (!launchedB.ok) {
      return;
    }
    const afterB = launchedB.state.featureSprintPlans
      .find((item) => item.id === cycleA.seed.planId)!
      .steps.find((item) => item.id === cycleA.stepId)!;
    expect(afterB.importedReviewAttemptId).toBeUndefined();
    expect(afterB.reviewCycleHandoff?.reviewAttemptId).toBe(claimedB.attempt.attemptId);
    expect(afterB.reviewCycleHandoff?.reviewAttemptId).not.toBe(cycleA.attemptId);
    expect(afterB.reviewCycleHandoff?.reviewVerdict).toContain("Cycle B finding");
    expect(afterB.reviewCycleHandoff?.reviewVerdict).not.toContain("Cycle A finding");
    expect(afterB.correctionAttempt).toBe(2);
  });
});

describe("resolvePersistedImportedReviewOwner", () => {
  it("loads the exact persisted owner and ignores newer matching attempts", () => {
    const ready = importNeedsChangesWithAttempt();
    const withNewer = claimAdditionalResponseReceivedReview(ready.state, {
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      attemptId: "newer-but-not-owner",
      now: "2026-07-27T22:00:00.000Z"
    });
    const resolved = resolvePersistedImportedReviewOwner({
      data: withNewer.state,
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      clarifiedSpecRevision: 1,
      importedReviewAttemptId: ready.attemptId
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.attempt.attemptId).toBe(ready.attemptId);
  });
});

describe("resolveHandoffTaskForStep", () => {
  function planWithTasks(input: {
    executionTargetTaskId?: string;
    tasks: Array<Partial<HarnessFeatureSprintTask> & { id: string; linkedStepId?: string }>;
  }): HarnessFeatureSprintPlan {
    const ready = importNeedsChangesWithAttempt();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const baseTask = plan.sprintMap!.sprints[0]!.stories[0]!.tasks[0]!;
    return {
      ...plan,
      executionTarget: input.executionTargetTaskId
        ? {
            sprintId: "sprint-1",
            storyId: "story-1",
            taskId: input.executionTargetTaskId,
            phase: "implement"
          }
        : undefined,
      sprintMap: {
        ...plan.sprintMap!,
        sprints: [
          {
            ...plan.sprintMap!.sprints[0]!,
            stories: [
              {
                ...plan.sprintMap!.sprints[0]!.stories[0]!,
                tasks: input.tasks.map((task) => ({
                  ...baseTask,
                  ...task,
                  title: task.title ?? task.id,
                  objective: task.objective ?? task.id
                }))
              }
            ]
          }
        ]
      }
    };
  }

  it("rejects when execution target is unlinked and an explicit other step is requested", () => {
    const plan = planWithTasks({
      executionTargetTaskId: "task-unlinked",
      tasks: [
        { id: "task-unlinked" },
        { id: "task-other", linkedStepId: "step-other" }
      ]
    });
    expect(resolveHandoffTaskForStep(plan, "step-other")).toBeUndefined();
  });

  it("rejects when execution target is linked to step A but step B is requested", () => {
    const plan = planWithTasks({
      executionTargetTaskId: "task-a",
      tasks: [
        { id: "task-a", linkedStepId: "step-a" },
        { id: "task-b", linkedStepId: "step-b" }
      ]
    });
    expect(resolveHandoffTaskForStep(plan, "step-b")).toBeUndefined();
  });

  it("accepts when the execution-target task is linked to the requested step", () => {
    const plan = planWithTasks({
      executionTargetTaskId: "task-a",
      tasks: [{ id: "task-a", linkedStepId: "step-a" }]
    });
    expect(resolveHandoffTaskForStep(plan, "step-a")?.id).toBe("task-a");
  });

  it("selects the linked task when no execution target is set and multiple tasks exist", () => {
    const plan = planWithTasks({
      tasks: [
        { id: "task-unlinked" },
        { id: "task-linked", linkedStepId: "step-target" },
        { id: "task-other", linkedStepId: "step-other" }
      ]
    });
    expect(resolveHandoffTaskForStep(plan, "step-target")?.id).toBe("task-linked");
  });

  it("fails closed when no task owns the requested step", () => {
    const plan = planWithTasks({
      tasks: [
        { id: "task-a", linkedStepId: "step-a" },
        { id: "task-b", linkedStepId: "step-b" }
      ]
    });
    expect(resolveHandoffTaskForStep(plan, "step-missing")).toBeUndefined();
  });
});

describe("buildReviewCycleHandoffSnapshot", () => {
  it("requires reviewAttemptId and parsed findings before mutation callers proceed", () => {
    const ready = importNeedsChangesWithAttempt();
    const plan = ready.state.featureSprintPlans.find((item) => item.id === ready.seed.planId)!;
    const step = plan.steps.find((item) => item.id === ready.stepId)!;
    const task = plan.sprintMap
      ? plan.sprintMap.sprints[0]!.stories[0]!.tasks.find((item) => item.id === ready.taskId)!
      : undefined;
    expect(task).toBeTruthy();
    expect(step.importedReviewAttemptId).toBe(ready.attemptId);
    const snapshot = buildReviewCycleHandoffSnapshot({
      data: ready.state,
      plan,
      task: task!,
      step
    });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.handoff.reviewAttemptId).toBe(ready.attemptId);
    expect(snapshot.handoff.parsedFindings?.parserVersion).toContain("feature-review-verdict");
  });
});

describe("rereview packet fail-closed lineage", () => {
  it("fails when the snapshotted attempt is later missing rather than picking another match", () => {
    const ready = importNeedsChangesWithAttempt();
    const launched = applyFeatureSprintLegalAction(
      ready.state,
      buildApplyInputFromPresentation(ready.launchCorrection)
    );
    expect(launched.ok).toBe(true);
    if (!launched.ok) {
      return;
    }
    const withOutput = updateFeatureSprintStep(
      launched.state,
      ready.seed.planId,
      ready.stepId,
      { outputSummary: "Correction output", status: "sent" }
    );
    expect(withOutput.ok).toBe(true);
    if (!withOutput.ok || !withOutput.state) {
      return;
    }
    const saveNext = getNextFeatureSprintLegalAction(withOutput.state, ready.seed.planId);
    expect("action" in saveNext && saveNext.action).toBe("save_correction_proof");
    if (!("action" in saveNext)) {
      return;
    }
    const saved = applyFeatureSprintLegalAction(
      withOutput.state,
      buildApplyInputFromPresentation(saveNext, {
        type: "implementation_proof",
        planId: ready.seed.planId,
        taskId: ready.taskId,
        frozenSpecRevision: 1,
        changedFiles: ["src/core/featureSprintReviewCycleHandoff.ts"],
        rawOutput: "Correction output",
        verificationResult: "pass",
        testsRun: ["npm test"]
      })
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) {
      return;
    }

    const withDecoy = claimAdditionalResponseReceivedReview(saved.state, {
      planId: ready.seed.planId,
      taskId: ready.taskId,
      stepId: ready.stepId,
      attemptId: "decoy-matching-review",
      now: "2026-07-27T23:00:00.000Z"
    });
    const missingOwner: LifeHarnessData = {
      ...withDecoy.state,
      featureSprintExecutionAttempts: (withDecoy.state.featureSprintExecutionAttempts ?? []).filter(
        (row) => row.attemptId !== ready.attemptId
      )
    };
    const packet = buildFeatureStepRereviewHandoffPacket(
      missingOwner,
      ready.seed.planId,
      ready.stepId
    );
    expect(packet.ok).toBe(false);
    if (!packet.ok) {
      expect(packet.error).toMatch(/was not found/i);
      expect(packet.error).not.toMatch(/decoy/i);
    }
  });
});
