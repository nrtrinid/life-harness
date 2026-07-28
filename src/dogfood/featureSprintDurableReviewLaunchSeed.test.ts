import { describe, expect, it } from "vitest";

import { getNextFeatureSprintLegalAction } from "../core/featureSprintNextLegalAction";
import {
  createDurableReviewReadyDogfoodState,
  FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_PLAN_ID
} from "./featureSprintDurableReviewLaunchSeed";

describe("featureSprintDurableReviewLaunchSeed", () => {
  it("reaches launch_review with proof already saved", () => {
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-durable-review"
    });
    expect(seed.nextAction).toBe("launch_review");
    expect(seed.planId).toBe(FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_PLAN_ID);

    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    expect("action" in next && next.action).toBe("launch_review");

    const plan = seed.state.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const step = plan.steps.find((item) => item.id === seed.stepId)!;
    expect(step.implementationProof).toBeTruthy();
    expect(step.outputSummary).toBeTruthy();
    expect(step.reviewStatus).toBeUndefined();
  });
});
