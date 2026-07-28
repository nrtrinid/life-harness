import { expect, test } from "@playwright/test";
import path from "node:path";

import {
  createDurableReviewReadyDogfoodState,
  FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_CARD_ID,
  FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_PLAN_ID,
  FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_TASK_ID
} from "../src/dogfood/featureSprintDurableReviewLaunchSeed";
import { openFeatureSprintBackroom } from "./helpers/featureSprintBackroom";
import {
  armHangNextRunResponse,
  captureRunPostBodies,
  getAttemptStatusFromRunner,
  getRunnerTestMetrics,
  resetRunnerTestMetrics
} from "./helpers/featureSprintRunnerProbe";
import { seedWebDogfoodStatePreserveAcrossReload } from "./helpers/webSeed";

test.describe("Feature Sprint durable review launch dogfood", () => {
  test("hang-next transport loss: Check status recovers review, Resume fills import, verdict reconciles", async ({
    page
  }) => {
    test.setTimeout(420_000);
    const repoPath = path.resolve(__dirname, "..");
    const seed = createDurableReviewReadyDogfoodState({ repoPath });
    expect(seed.nextAction).toBe("launch_review");

    await resetRunnerTestMetrics();
    const interception = captureRunPostBodies(page);

    await seedWebDogfoodStatePreserveAcrossReload(page, seed.state);
    await openFeatureSprintBackroom(page, FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_CARD_ID);

    await expect(page.getByText("Next legal action", { exact: true })).toBeVisible();
    await expect(page.getByText("Kernel-managed", { exact: true })).toBeVisible();
    await expect(page.getByText("Action: launch_review", { exact: true })).toBeVisible();

    await armHangNextRunResponse();

    const launchButton = page.getByRole("button", { name: "Launch Launch review" });
    await launchButton.scrollIntoViewIfNeeded();
    await launchButton.click({ force: true });

    await expect(page.getByText("Durable review attempt", { exact: true })).toBeVisible({
      timeout: 120_000
    });
    await expect.poll(async () => interception.capturedAttemptIds.length, { timeout: 120_000 }).toBe(1);
    const attemptId = interception.capturedAttemptIds[0];
    expect(attemptId).toBeTruthy();
    expect(interception.runPostRequests).toHaveLength(1);

    await expect.poll(async () => (await getRunnerTestMetrics()).spawnCount, { timeout: 120_000 }).toBe(1);
    await expect
      .poll(async () => (await getAttemptStatusFromRunner(attemptId!)).status, { timeout: 120_000 })
      .toBe("completed");
    await expect
      .poll(async () => (await getAttemptStatusFromRunner(attemptId!)).resultOk, { timeout: 30_000 })
      .toBe(true);

    const postBody = interception.runPostRequests[0]?.postDataJSON() as {
      attemptId?: string;
      attemptBinding?: {
        planId?: string;
        taskId?: string;
        stepId?: string;
        phase?: string;
        profile?: string;
        actionId?: string;
        stateRevision?: number;
        clarifiedSpecRevision?: number;
      };
    };
    expect(postBody.attemptId).toBe(attemptId);
    expect(postBody.attemptBinding?.planId).toBe(FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_PLAN_ID);
    expect(postBody.attemptBinding?.taskId).toBe(FEATURE_SPRINT_DURABLE_REVIEW_DOGFOOD_TASK_ID);
    expect(postBody.attemptBinding?.stepId).toBe(seed.stepId);
    expect(postBody.attemptBinding?.phase).toBe("review");
    expect(postBody.attemptBinding?.profile).toMatch(/_review$/);
    expect(postBody.attemptBinding?.actionId).toContain("launch_review");
    expect(typeof postBody.attemptBinding?.stateRevision).toBe("number");
    expect(typeof postBody.attemptBinding?.clarifiedSpecRevision).toBe("number");

    // Refresh must restore the open review attempt without relaunch.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("card-detail-mode-backroom").click();
    await page.getByTestId("card-backroom-sprint-metadata").click();
    await expect(page.getByText("Durable review attempt", { exact: true })).toBeVisible();
    await expect(page.getByText(attemptId!, { exact: false })).toBeVisible();

    const metricsBeforeRecover = await getRunnerTestMetrics();
    expect(metricsBeforeRecover.spawnCount).toBe(1);

    const statusGets: string[] = [];
    const runPostsAfterLaunch: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "GET" && request.url().includes("/feature-sprint/attempts/")) {
        statusGets.push(request.url());
      }
      if (request.method() === "POST" && request.url().includes("/feature-sprint/run")) {
        runPostsAfterLaunch.push(request.url());
      }
    });

    const checkButton = page.getByText("Check runner status", { exact: true });
    await checkButton.scrollIntoViewIfNeeded();
    await checkButton.click({ force: true });
    await expect
      .poll(async () => statusGets.some((url) => url.includes(attemptId!)), { timeout: 30_000 })
      .toBe(true);
    await expect(
      page.getByText(
        "Recovered journaled review success after transport loss. Local runner history repaired. No provider relaunch.",
        { exact: true }
      )
    ).toBeVisible({ timeout: 30_000 });

    await expect(page.getByText(`${attemptId} · response_received`, { exact: false })).toBeVisible();
    expect(runPostsAfterLaunch).toEqual([]);
    expect((await getRunnerTestMetrics()).spawnCount).toBe(1);

    await page.getByText("Resume apply result", { exact: true }).click();
    await expect(
      page.getByText(
        "Loaded persisted review attempt result into the review import field. Inspect, then Import review verdict. No provider relaunch.",
        { exact: true }
      )
    ).toBeVisible();
    expect(runPostsAfterLaunch).toEqual([]);

    const reviewImport = page.getByTestId("feature-sprint-review-import-input");
    await expect(reviewImport).not.toHaveValue("");
    await expect(reviewImport).toHaveValue(/feature-review-verdict/);

    // Implementation output box must stay empty / not receive review text via Resume.
    const agentOutput = page.getByTestId("feature-sprint-agent-output-input");
    if (await agentOutput.count()) {
      const value = await agentOutput.inputValue();
      expect(value.includes("feature-review-verdict")).toBe(false);
    }

    await expect(page.getByText("Action: import_review_verdict", { exact: true })).toBeVisible({
      timeout: 30_000
    });

    const importButton = page.getByTestId("feature-sprint-import-review-verdict");
    await importButton.scrollIntoViewIfNeeded();
    await importButton.click({ force: true });

    await expect(page.getByText(/Review verdict imported|Imported review verdict/i).first()).toBeVisible({
      timeout: 30_000
    });

    await expect(page.getByText("Durable review attempt", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Action: advance_task", { exact: true })).toBeVisible({
      timeout: 30_000
    });

    const finalMetrics = await getRunnerTestMetrics();
    expect(finalMetrics.spawnCount).toBe(1);
    expect(finalMetrics.lastAttemptId).toBe(attemptId);
  });
});
