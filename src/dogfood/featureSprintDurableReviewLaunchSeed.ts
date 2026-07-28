import { applyFeatureSprintLegalAction } from "../core/featureSprintApplyLegalAction";
import { buildApplyInputFromPresentation } from "../core/featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "../core/featureSprintNextLegalAction";
import { updateFeatureSprintStep } from "../core/featureSprintOrchestrator";
import type { LifeHarnessData } from "../core/lifeHarnessData";
import type { HarnessFeatureSprintLegalAction } from "../core/types";
import {
  createDurableLaunchReadyDogfoodState,
  FEATURE_SPRINT_DURABLE_LAUNCH_ALLOWED_PATHS,
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_CARD_ID,
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_PLAN_ID,
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_TASK_ID,
  FEATURE_SPRINT_DURABLE_LAUNCH_VERIFY_COMMAND
} from "./featureSprintDurableLaunchSeed";

export const FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_CARD_ID =
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_CARD_ID;
export const FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_PLAN_ID =
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_PLAN_ID;
export const FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_TASK_ID =
  FEATURE_SPRINT_DURABLE_LAUNCH_DOGFOOD_TASK_ID;

export type DurableReviewReadyDogfoodSeed = {
  state: LifeHarnessData;
  cardId: string;
  planId: string;
  taskId: string;
  stepId: string;
  nextAction: HarnessFeatureSprintLegalAction;
};

const PROOF_RAW_OUTPUT = "Implemented durable review dogfood slice.";
const PROOF_CHANGED_FILES = [".life-harness/mock-implementation-result.md"];

/**
 * Seed a kernel-managed sprint one UI click away from launch_review.
 * Reuses the durable-implementation seed, then records launch intent, injects
 * output, and saves validated proof through the kernel (no provider spawn).
 */
export function createDurableReviewReadyDogfoodState(input?: {
  repoPath?: string;
  verificationCommand?: string;
  allowedPaths?: string[];
  now?: string;
}): DurableReviewReadyDogfoodSeed {
  const launchReady = createDurableLaunchReadyDogfoodState({
    repoPath: input?.repoPath,
    verificationCommand: input?.verificationCommand ?? FEATURE_SPRINT_DURABLE_LAUNCH_VERIFY_COMMAND,
    allowedPaths: input?.allowedPaths ?? [...FEATURE_SPRINT_DURABLE_LAUNCH_ALLOWED_PATHS],
    now: input?.now
  });

  let state = launchReady.state;
  let now = new Date(input?.now ?? "2026-07-27T18:00:00.000Z");

  const launch = getNextFeatureSprintLegalAction(state, launchReady.planId, now);
  if (!("action" in launch) || launch.action !== "launch_implementation") {
    throw new Error("Durable review seed expected launch_implementation.");
  }
  const launched = applyFeatureSprintLegalAction(
    state,
    buildApplyInputFromPresentation(launch),
    now
  );
  if (!launched.ok) {
    throw new Error(launched.error);
  }
  state = launched.state;
  now = new Date(now.getTime() + 1000);

  const planAfterLaunch = state.featureSprintPlans.find((item) => item.id === launchReady.planId)!;
  const stepId = planAfterLaunch.currentStepId;
  if (!stepId) {
    throw new Error("Durable review seed missing step after launch_implementation.");
  }

  const withOutput = updateFeatureSprintStep(
    state,
    launchReady.planId,
    stepId,
    {
      outputSummary: PROOF_RAW_OUTPUT,
      status: "sent",
      frozenSpecRevision: planAfterLaunch.clarifiedSpec?.revision ?? 1
    },
    now
  );
  if (!withOutput.ok || !withOutput.state) {
    throw new Error(("error" in withOutput ? withOutput.error : undefined) ?? "Failed to inject implementation output.");
  }
  state = withOutput.state;
  now = new Date(now.getTime() + 1000);

  const saveNext = getNextFeatureSprintLegalAction(state, launchReady.planId, now);
  if (!("action" in saveNext) || saveNext.action !== "save_implementation_proof") {
    throw new Error(`Durable review seed expected save_implementation_proof, got ${JSON.stringify(saveNext)}`);
  }
  const proofSaved = applyFeatureSprintLegalAction(
    state,
    buildApplyInputFromPresentation(saveNext, {
      type: "implementation_proof",
      planId: launchReady.planId,
      taskId: launchReady.taskId,
      frozenSpecRevision: planAfterLaunch.clarifiedSpec?.revision ?? 1,
      changedFiles: PROOF_CHANGED_FILES,
      rawOutput: PROOF_RAW_OUTPUT,
      verificationResult: "pass",
      testsRun: [FEATURE_SPRINT_DURABLE_LAUNCH_VERIFY_COMMAND]
    }),
    now
  );
  if (!proofSaved.ok) {
    throw new Error(proofSaved.error);
  }
  state = proofSaved.state;

  const reviewNext = getNextFeatureSprintLegalAction(state, launchReady.planId);
  if (!("action" in reviewNext) || reviewNext.action !== "launch_review") {
    throw new Error(`Durable review seed expected launch_review, got ${JSON.stringify(reviewNext)}`);
  }

  return {
    state,
    cardId: launchReady.cardId,
    planId: launchReady.planId,
    taskId: launchReady.taskId,
    stepId,
    nextAction: reviewNext.action
  };
}
