import { describe, expect, it } from "vitest";

import { createCleanBootstrapState } from "../data/createSeedState";
import {
  attachFeatureSprintExecutionAttemptResponse,
  claimFeatureSprintExecutionAttempt,
  markFeatureSprintExecutionAttemptRunning
} from "./featureSprintExecutionAttempt";
import {
  canStageReviewOutputOnStep,
  describeStagedReviewOutputDetail,
  finalizeDurableReviewImportAfterApply,
  findPlanStepForDurableReviewAttempt,
  resolveDurableReviewStageStepId
} from "./featureSprintReviewAttemptRecovery";
import type { LifeHarnessData } from "./lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintStep
} from "./types";

function stepA(overrides: Partial<HarnessFeatureSprintStep> = {}): HarnessFeatureSprintStep {
  return {
    id: "step-a",
    title: "Step A",
    goal: "Do A",
    status: "sent",
    acceptanceCriteria: ["A done"],
    outputSummary: "Implemented A.",
    createdAt: "2026-07-27T12:00:00.000Z",
    updatedAt: "2026-07-27T12:00:00.000Z",
    ...overrides
  };
}

function stepB(overrides: Partial<HarnessFeatureSprintStep> = {}): HarnessFeatureSprintStep {
  return {
    id: "step-b",
    title: "Step B",
    goal: "Do B",
    status: "ready",
    acceptanceCriteria: ["B done"],
    createdAt: "2026-07-27T12:00:00.000Z",
    updatedAt: "2026-07-27T12:00:00.000Z",
    ...overrides
  };
}

function planWithSteps(
  steps: HarnessFeatureSprintStep[],
  currentStepId = "step-b"
): HarnessFeatureSprintPlan {
  return {
    id: "plan-1",
    cardId: "card-1",
    title: "Plan",
    goal: "Test durable review staging",
    status: "in_progress",
    acceptanceCriteria: ["ok"],
    nonGoals: [],
    constraints: [],
    createdAt: "2026-07-27T12:00:00.000Z",
    updatedAt: "2026-07-27T12:00:00.000Z",
    currentStepId,
    steps
  };
}

function dataWithPlan(plan: HarnessFeatureSprintPlan): LifeHarnessData {
  const base = createCleanBootstrapState();
  return {
    ...base,
    featureSprintPlans: [plan]
  };
}

function reviewAttempt(
  overrides: Partial<HarnessFeatureSprintExecutionAttempt> = {}
): HarnessFeatureSprintExecutionAttempt {
  return {
    attemptId: "attempt-review-1",
    planId: "plan-1",
    actionId: "plan-1::launch_review",
    stateRevision: 4,
    profile: "cursor_review",
    status: "response_received",
    claimedAt: "2026-07-27T12:00:00.000Z",
    updatedAt: "2026-07-27T12:01:00.000Z",
    taskId: "task-1",
    stepId: "step-a",
    phase: "review",
    clarifiedSpecRevision: 1,
    historyRunId: "run-review-1",
    result: {
      ok: true,
      profile: "cursor_review",
      outputText: "```feature-review-verdict\nstatus: accepted\nnotes: ok\n```",
      startedAt: "2026-07-27T12:00:30.000Z",
      completedAt: "2026-07-27T12:01:00.000Z",
      runId: "run-review-1",
      resultUsability: "usable"
    },
    ...overrides
  };
}

describe("resolveDurableReviewStageStepId", () => {
  it("stages onto the attempt-bound step even when currentStepId differs", () => {
    const plan = planWithSteps([stepA(), stepB()], "step-b");
    const resolved = resolveDurableReviewStageStepId(reviewAttempt({ stepId: "step-a" }), plan);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.stepId).toBe("step-a");
    expect(resolved.step.id).toBe("step-a");
  });

  it("fails closed when durable attempt is missing stepId", () => {
    const plan = planWithSteps([stepA(), stepB()], "step-b");
    const resolved = resolveDurableReviewStageStepId(
      reviewAttempt({ stepId: undefined }),
      plan
    );
    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.error).toMatch(/missing stepId/i);
  });

  it("fails closed when attempt stepId is not on the plan", () => {
    const plan = planWithSteps([stepA(), stepB()], "step-b");
    const resolved = resolveDurableReviewStageStepId(
      reviewAttempt({ stepId: "step-missing" }),
      plan
    );
    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.error).toMatch(/not found/i);
  });
});

describe("canStageReviewOutputOnStep", () => {
  it("allows staging only when reviewStatus is absent", () => {
    expect(canStageReviewOutputOnStep({ reviewStatus: undefined })).toBe(true);
    expect(canStageReviewOutputOnStep({})).toBe(true);
    expect(canStageReviewOutputOnStep({ reviewStatus: "accepted" })).toBe(false);
    expect(canStageReviewOutputOnStep({ reviewStatus: "needs_changes" })).toBe(false);
  });
});

describe("accepted verdict clobber prevention helpers", () => {
  it("Check/Resume path must not overwrite accepted step verdict (attempt-bound)", () => {
    const acceptedVerdict = "Accepted after cleanup.";
    const recoveredRaw = "```feature-review-verdict\nstatus: accepted\nnotes: RAW\n```";
    const plan = planWithSteps(
      [
        stepA({
          reviewVerdict: acceptedVerdict,
          reviewStatus: "accepted"
        }),
        stepB()
      ],
      "step-b"
    );
    const data = dataWithPlan(plan);
    const attempt = reviewAttempt({
      stepId: "step-a",
      result: {
        ok: true,
        profile: "cursor_review",
        outputText: recoveredRaw,
        startedAt: "2026-07-27T12:00:30.000Z",
        completedAt: "2026-07-27T12:01:00.000Z",
        runId: "run-review-1",
        resultUsability: "usable"
      }
    });

    const located = findPlanStepForDurableReviewAttempt(data, attempt);
    expect(located.ok).toBe(true);
    if (!located.ok) {
      return;
    }
    // Textarea may be filled from attempt.result.outputText by callers.
    expect(attempt.result?.outputText).toBe(recoveredRaw);
    // Authoritative step fields must not be staged over once reviewStatus exists.
    expect(canStageReviewOutputOnStep(located.step)).toBe(false);
    expect(located.step.reviewVerdict).toBe(acceptedVerdict);
    expect(located.step.reviewStatus).toBe("accepted");
    expect(located.step.id).toBe("step-a");
    expect(plan.currentStepId).toBe("step-b");
  });

  it("import-pending step without reviewStatus may stage recovered output", () => {
    const plan = planWithSteps([stepA({ reviewVerdict: undefined }), stepB()], "step-b");
    const data = dataWithPlan(plan);
    const located = findPlanStepForDurableReviewAttempt(data, reviewAttempt({ stepId: "step-a" }));
    expect(located.ok).toBe(true);
    if (!located.ok) {
      return;
    }
    expect(canStageReviewOutputOnStep(located.step)).toBe(true);
    expect(located.step.id).toBe("step-a");
  });
});

describe("finalizeDurableReviewImportAfterApply", () => {
  it("reports partial success when reconciliation fails after import", () => {
    const attempt = reviewAttempt({ status: "response_received" });
    const finalize = finalizeDurableReviewImportAfterApply({
      owningAttemptId: attempt.attemptId,
      attempts: [attempt],
      planId: "plan-1",
      reconcile: () => ({ ok: false, message: "Could not persist reconciled attempt." })
    });

    expect(finalize.ok).toBe(false);
    if (finalize.ok) {
      return;
    }
    expect(finalize.partial).toBe(true);
    expect(finalize.clearImportText).toBe(false);
    expect(finalize.markHistoryImported).toBe(false);
    expect(finalize.attemptId).toBe(attempt.attemptId);
    expect(finalize.notice).toMatch(/verdict imported/i);
    expect(finalize.notice).toMatch(/could not be closed/i);
    expect(finalize.notice).toMatch(/Abandon attempt|Check status/i);
    // Attempt remains open (caller did not reconcile successfully).
    expect(attempt.status).toBe("response_received");
  });

  it("clears import UI only when reconciliation succeeds", () => {
    const attempt = reviewAttempt({ status: "response_received" });
    const finalize = finalizeDurableReviewImportAfterApply({
      owningAttemptId: attempt.attemptId,
      attempts: [attempt],
      planId: "plan-1",
      reconcile: () => ({ ok: true })
    });

    expect(finalize.ok).toBe(true);
    if (!finalize.ok) {
      return;
    }
    expect(finalize.clearImportText).toBe(true);
    expect(finalize.markHistoryImported).toBe(true);
    expect(finalize.historyRunId).toBe("run-review-1");
    expect(finalize.notice).toBe("Review verdict imported.");
  });

  it("does not mark history imported when owning attempt is missing", () => {
    const finalize = finalizeDurableReviewImportAfterApply({
      owningAttemptId: "missing-attempt",
      attempts: [reviewAttempt()],
      planId: "plan-1",
      reconcile: () => ({ ok: true })
    });
    expect(finalize.ok).toBe(false);
    if (finalize.ok) {
      return;
    }
    expect(finalize.markHistoryImported).toBe(false);
    expect(finalize.clearImportText).toBe(false);
  });
});

describe("describeStagedReviewOutputDetail", () => {
  it("describes staged output without treating it as accepted", () => {
    expect(
      describeStagedReviewOutputDetail({
        reviewVerdict: "raw output",
        reviewStatus: undefined
      })
    ).toBe("Review output staged — manual verdict import required.");
    expect(
      describeStagedReviewOutputDetail({
        reviewVerdict: "accepted text",
        reviewStatus: "accepted"
      })
    ).toBeUndefined();
  });
});

describe("claimFeatureSprintExecutionAttempt review identity", () => {
  it("rejects durable review claims missing taskId or stepId", () => {
    const data = createCleanBootstrapState();
    const missingTask = claimFeatureSprintExecutionAttempt(data, {
      planId: "plan-1",
      actionId: "a1",
      stateRevision: 1,
      profile: "cursor_review",
      stepId: "step-a"
    });
    expect(missingTask.ok).toBe(false);
    if (!missingTask.ok) {
      expect(missingTask.error).toMatch(/taskId and stepId/i);
    }

    const missingStep = claimFeatureSprintExecutionAttempt(data, {
      planId: "plan-1",
      actionId: "a2",
      stateRevision: 1,
      profile: "cursor_review",
      taskId: "task-1"
    });
    expect(missingStep.ok).toBe(false);

    const ok = claimFeatureSprintExecutionAttempt(data, {
      planId: "plan-1",
      actionId: "a3",
      stateRevision: 1,
      profile: "cursor_review",
      taskId: "task-1",
      stepId: "step-a"
    });
    expect(ok.ok).toBe(true);
  });

  it("still allows implementation claims without requiring review-only fields beyond existing rules", () => {
    const data = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(data, {
      planId: "plan-1",
      actionId: "impl-1",
      stateRevision: 1,
      profile: "codex_implementation"
    });
    expect(claimed.ok).toBe(true);
  });
});

describe("end-to-end staging ownership via helpers", () => {
  it("does not stage onto ambient current step when attempt step is missing", () => {
    const plan = planWithSteps(
      [
        stepA({ reviewVerdict: undefined }),
        stepB({ reviewVerdict: "should-stay" })
      ],
      "step-b"
    );
    const data = dataWithPlan(plan);
    const located = findPlanStepForDurableReviewAttempt(
      data,
      reviewAttempt({ stepId: undefined })
    );
    expect(located.ok).toBe(false);
    expect(plan.steps.find((s) => s.id === "step-b")?.reviewVerdict).toBe("should-stay");
  });

  it("attaches a real review response then resolves only step A for staging", () => {
    let state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, {
      planId: "plan-1",
      actionId: "plan-1::review",
      stateRevision: 1,
      profile: "cursor_review",
      taskId: "task-1",
      stepId: "step-a",
      phase: "review",
      clarifiedSpecRevision: 1
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    state = claimed.state;
    const running = markFeatureSprintExecutionAttemptRunning(state, claimed.attempt.attemptId);
    expect(running.ok).toBe(true);
    if (!running.ok) {
      return;
    }
    state = running.state;
    const attached = attachFeatureSprintExecutionAttemptResponse(
      state,
      claimed.attempt.attemptId,
      {
        ok: true,
        profile: "cursor_review",
        outputText: "review raw",
        startedAt: "2026-07-27T12:00:01.000Z",
        completedAt: "2026-07-27T12:00:02.000Z",
        runId: "run-1",
        resultUsability: "usable"
      }
    );
    expect(attached.ok).toBe(true);
    if (!attached.ok) {
      return;
    }
    const plan = planWithSteps([stepA(), stepB()], "step-b");
    const data = {
      ...attached.state,
      featureSprintPlans: [plan]
    };
    const located = findPlanStepForDurableReviewAttempt(data, attached.attempt);
    expect(located.ok).toBe(true);
    if (!located.ok) {
      return;
    }
    expect(located.step.id).toBe("step-a");
    expect(canStageReviewOutputOnStep(located.step)).toBe(true);
  });
});
