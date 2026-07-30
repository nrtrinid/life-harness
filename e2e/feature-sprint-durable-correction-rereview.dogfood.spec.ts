import { expect, test } from "@playwright/test";
import path from "node:path";

import {
  createDurableReviewReadyDogfoodState,
  FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_CARD_ID
} from "../src/dogfood/featureSprintDurableReviewLaunchSeed";
import { openFeatureSprintBackroom } from "./helpers/featureSprintBackroom";
import { seedWebDogfoodStatePreserveAcrossReload } from "./helpers/webSeed";

test.describe("Feature Sprint durable correction and rereview dogfood", () => {
  test("initial needs_changes automatically completes one correction and accepted rereview", async ({
    page
  }) => {
    test.setTimeout(240_000);
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: path.resolve(__dirname, "..")
    });
    const purposes: string[] = [];

    await page.route("**/feature-sprint/run", async (route) => {
      const request = route.request();
      const body = request.postDataJSON() as {
        profile: string;
        attemptId: string;
        attemptBinding: {
          planId: string;
          taskId: string;
          stepId: string;
          clarifiedSpecRevision: number;
          purpose: "initial_review" | "correction" | "rereview";
          correctionCycle?: number;
          priorReviewAttemptId?: string;
          correctionAttemptId?: string;
          reviewCycleHandoffId?: string;
        };
        executionContext?: unknown;
        verificationCommands?: string[];
      };
      const binding = body.attemptBinding;
      purposes.push(binding.purpose);
      const base = {
        ok: true,
        profile: body.profile,
        startedAt: "2026-07-30T19:00:00.000Z",
        completedAt: "2026-07-30T19:01:00.000Z",
        runId: `dogfood-${body.attemptId}`,
        runnerMode: "mock",
        terminationReason: "completed",
        failureClass: "none",
        resultUsability: "usable",
        executionContext: body.executionContext
      };

      if (binding.purpose === "correction") {
        const verificationCommands = body.verificationCommands?.length
          ? body.verificationCommands
          : ["node --version"];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ...base,
            outputText: `\`\`\`feature-correction-result
${JSON.stringify(
  {
    findingsAddressed: ["Resolved the dogfood review finding."],
    filesChanged: [".life-harness/mock-implementation-result.md"],
    verificationCommands,
    verificationResults: ["All durable verification commands passed."],
    unresolvedFindings: [],
    correctionCycle: binding.correctionCycle,
    attemptId: body.attemptId,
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
\`\`\``,
            changedFiles: [".life-harness/mock-implementation-result.md"],
            diffStat: " .life-harness/mock-implementation-result.md | 1 +",
            gitStatus: "?? .life-harness/mock-implementation-result.md",
            verificationResults: verificationCommands.map((command) => ({
              command,
              status: "passed",
              exitCode: 0,
              startedAt: "2026-07-30T19:00:20.000Z",
              completedAt: "2026-07-30T19:00:21.000Z"
            }))
          })
        });
        return;
      }

      const isRereview = binding.purpose === "rereview";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...base,
          outputText: `\`\`\`feature-review-verdict
${JSON.stringify(
  {
    status: isRereview ? "accepted" : "needs_changes",
    verdict: isRereview
      ? "Dogfood rereview accepted the exact correction."
      : "Dogfood initial review found one exact defect.",
    nextPrompt: isRereview ? undefined : "Fix the dogfood defect.",
    followUps: [],
    attemptId: body.attemptId,
    planId: binding.planId,
    taskId: binding.taskId,
    stepId: binding.stepId,
    clarifiedSpecRevision: binding.clarifiedSpecRevision,
    ...(isRereview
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
\`\`\``
        })
      });
    });

    await seedWebDogfoodStatePreserveAcrossReload(page, seed.state);
    await openFeatureSprintBackroom(page, FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_CARD_ID);
    await expect(page.getByText("Action: launch_review", { exact: true })).toBeVisible();

    const launch = page.getByRole("button", { name: "Launch Launch review" });
    await launch.scrollIntoViewIfNeeded();
    await launch.click({ force: true });

    await expect(page.getByText("Action: advance_task", { exact: true })).toBeVisible({
      timeout: 120_000
    });
    expect(purposes).toEqual(["initial_review", "correction", "rereview"]);
    await expect(page.getByTestId("feature-sprint-review-import-input")).toHaveValue(
      /Dogfood rereview accepted/
    );
    await expect(page.getByText("Action: launch_correction", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Action: import_review_verdict", { exact: true })).toHaveCount(0);
  });
});
