import type { LifeHarnessData } from "./lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintStep
} from "./types";
import { isReviewProfile } from "./featureSprintRunner";

/**
 * Durable review output must stage onto the attempt-bound step only.
 * Missing/invalid stepId fails closed — never fall back to ambient currentStepId.
 */
export function resolveDurableReviewStageStepId(
  attempt: HarnessFeatureSprintExecutionAttempt,
  plan: HarnessFeatureSprintPlan
): { ok: true; stepId: string; step: HarnessFeatureSprintStep } | { ok: false; error: string } {
  const stepId = attempt.stepId?.trim();
  if (!stepId) {
    return {
      ok: false,
      error: "Durable review attempt is missing stepId; cannot stage review output."
    };
  }
  const step = plan.steps.find((item) => item.id === stepId);
  if (!step) {
    return {
      ok: false,
      error: `Durable review attempt stepId ${stepId} was not found on the plan.`
    };
  }
  return { ok: true, stepId, step };
}

/** Stage raw runner output only while the step has no imported reviewStatus. */
export function canStageReviewOutputOnStep(
  step: Pick<HarnessFeatureSprintStep, "reviewStatus"> | undefined
): boolean {
  return !step?.reviewStatus;
}

export type FinalizeDurableReviewImportInput = {
  owningAttemptId?: string;
  attempts: HarnessFeatureSprintExecutionAttempt[];
  planId: string;
  reconcile: (attemptId: string) => { ok: boolean; message?: string };
};

export type FinalizeDurableReviewImportResult =
  | {
      ok: true;
      clearImportText: true;
      markHistoryImported: true;
      historyRunId?: string;
      notice: string;
    }
  | {
      ok: false;
      partial: true;
      clearImportText: false;
      markHistoryImported: false;
      attemptId?: string;
      notice: string;
    };

/**
 * After a successful kernel import_review_verdict, close the owning durable review
 * attempt. Reconciliation failure is a partial success — never report total completion.
 */
export function finalizeDurableReviewImportAfterApply(
  input: FinalizeDurableReviewImportInput
): FinalizeDurableReviewImportResult {
  const owningAttemptId = input.owningAttemptId?.trim() || undefined;
  if (!owningAttemptId) {
    return {
      ok: true,
      clearImportText: true,
      markHistoryImported: true,
      notice: "Review verdict imported."
    };
  }

  const attempt = input.attempts.find((row) => row.attemptId === owningAttemptId);
  if (!attempt) {
    return {
      ok: false,
      partial: true,
      clearImportText: false,
      markHistoryImported: false,
      attemptId: owningAttemptId,
      notice:
        "Review verdict imported, but the durable review attempt could not be found to close. Use Check status or Abandon attempt before launching again."
    };
  }

  if (!isReviewProfile(attempt.profile) || attempt.planId !== input.planId) {
    return {
      ok: false,
      partial: true,
      clearImportText: false,
      markHistoryImported: false,
      attemptId: owningAttemptId,
      notice:
        "Review verdict imported, but the durable review attempt identity did not match this plan. Use Abandon attempt before launching again."
    };
  }

  if (attempt.status !== "response_received") {
    return {
      ok: false,
      partial: true,
      clearImportText: false,
      markHistoryImported: false,
      attemptId: owningAttemptId,
      notice: `Review verdict imported, but review attempt ${owningAttemptId} is ${attempt.status} and could not be closed. Use Check status or Abandon attempt before launching again.`
    };
  }

  const reconciled = input.reconcile(owningAttemptId);
  if (!reconciled.ok) {
    return {
      ok: false,
      partial: true,
      clearImportText: false,
      markHistoryImported: false,
      attemptId: owningAttemptId,
      notice: `Review verdict imported, but the durable review attempt could not be closed: ${
        reconciled.message ?? "reconciliation failed"
      }. Use Check status or Abandon attempt before launching again.`
    };
  }

  return {
    ok: true,
    clearImportText: true,
    markHistoryImported: true,
    historyRunId: attempt.historyRunId,
    notice: "Review verdict imported."
  };
}

export function describeStagedReviewOutputDetail(step: {
  reviewVerdict?: string;
  reviewStatus?: string;
}): string | undefined {
  if (step.reviewVerdict && !step.reviewStatus) {
    return "Review output staged — manual verdict import required.";
  }
  return undefined;
}

/** Locate plan step for an attempt using attempt.stepId only (fail closed). */
export function findPlanStepForDurableReviewAttempt(
  data: LifeHarnessData,
  attempt: HarnessFeatureSprintExecutionAttempt
): { ok: true; plan: HarnessFeatureSprintPlan; step: HarnessFeatureSprintStep } | { ok: false; error: string } {
  const plan = data.featureSprintPlans.find((item) => item.id === attempt.planId);
  if (!plan) {
    return { ok: false, error: `Plan not found for review attempt: ${attempt.planId}` };
  }
  const resolved = resolveDurableReviewStageStepId(attempt, plan);
  if (!resolved.ok) {
    return resolved;
  }
  return { ok: true, plan, step: resolved.step };
}
