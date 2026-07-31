import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { claimFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { createMockKernelSprintSeed } from "../../core/featureSprintKernelDogfood";
import { createFeatureSprintHeadlessSession } from "./featureSprintHeadlessSession";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { HarnessFeatureSprintPlan, HarnessFeatureSprintStep } from "../../core/types";
import { createSeedState } from "../../data/createSeedState";
import { serializeEnvelope } from "../../storage/persistence";
import { createFileStorageAdapter } from "../../storage/fileStorageAdapter";
import { createLifeHarnessPersistenceCoordinator } from "./persistenceCoordinator";

function tempStateFile(prefix: string, state: LifeHarnessData): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const stateFile = join(dir, "life-harness.snapshot.json");
  writeFileSync(stateFile, serializeEnvelope(state), "utf8");
  return stateFile;
}

describe("createFeatureSprintHeadlessSession", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const stateFile of cleanupDirs) {
      rmSync(join(stateFile, ".."), { recursive: true, force: true });
    }
    cleanupDirs.length = 0;
  });

  it("loads and hydrates valid persisted state", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-load-", seed.state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    const loaded = await session.load();
    expect(loaded.ok).toBe(true);
    expect(session.read()?.featureSprintPlans.some((plan) => plan.id === seed.planId)).toBe(true);
  });

  it("inspects an exact kernel-managed plan and calculates Next Legal Action", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-inspect-kernel-", seed.state);
    cleanupDirs.push(stateFile);
    const now = new Date("2026-07-28T12:00:00.000Z");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile, now: () => now });
    await session.load();
    const inspection = session.inspectPlan(seed.planId, now);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(inspection.kernelManaged).toBe(true);
    expect(inspection.nextLegalAction.ok).toBe(true);
    if (!inspection.nextLegalAction.ok) {
      return;
    }
    const direct = getNextFeatureSprintLegalAction(session.read()!, seed.planId, now);
    expect(inspection.nextLegalAction.next).toEqual(direct);
  });

  it("reports legacy plans as non-kernel-managed", async () => {
    const state = createSeedState();
    const legacyPlan: HarnessFeatureSprintPlan = {
      id: "plan-legacy",
      cardId: state.cards[0]!.id,
      title: "Legacy",
      goal: "Manual",
      status: "planning",
      acceptanceCriteria: [],
      nonGoals: [],
      constraints: [],
      steps: [],
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z"
    };
    state.featureSprintPlans = [legacyPlan];
    const stateFile = tempStateFile("lh-headless-legacy-", state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const inspection = session.inspectPlan("plan-legacy");
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(inspection.kernelManaged).toBe(false);
    expect(inspection.kernelMode).toBe("legacy_manual");
  });

  it("fails clearly when the plan is missing", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-missing-plan-", seed.state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const inspection = session.inspectPlan("plan-does-not-exist");
    expect(inspection.ok).toBe(false);
    if (inspection.ok) {
      return;
    }
    expect(inspection.code).toBe("plan_not_found");
  });

  it("flushes accepted mutations synchronously and reloads in a new session", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-mutate-", seed.state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const marker = "headless-session-marker-v0.1";

    const mutated = await session.mutate((data) => {
      const next = structuredClone(data);
      const plan = next.featureSprintPlans.find((item) => item.id === seed.planId);
      if (!plan) {
        return { ok: false, reason: "plan missing in mutation" };
      }
      plan.title = marker;
      return { ok: true, state: next, metadata: { marker } };
    });
    expect(mutated.ok).toBe(true);
    if (!mutated.ok) {
      return;
    }
    expect(mutated.persisted).toBe(true);

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await reloaded.load();
    const plan = reloaded.read()?.featureSprintPlans.find((item) => item.id === seed.planId);
    expect(plan?.title).toBe(marker);
  });

  it("does not write when the mutation rejects", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-reject-", seed.state);
    cleanupDirs.push(stateFile);
    const before = readFileSync(stateFile, "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const result = await session.mutate(() => ({ ok: false, reason: "intentional reject" }));
    expect(result.ok).toBe(false);
    expect(readFileSync(stateFile, "utf8")).toBe(before);
    expect(session.read()?.featureSprintPlans.find((item) => item.id === seed.planId)?.title).toBe(
      "Kernel mock sprint"
    );
  });

  it("does not report success when persistence fails", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-persist-fail-", seed.state);
    cleanupDirs.push(stateFile);
    const before = readFileSync(stateFile, "utf8");

    const adapter = createFileStorageAdapter(stateFile);
    const failingAdapter = {
      ...adapter,
      saveRawResult: () =>
        ({ ok: false, code: "write_failed", message: "simulated write failure" }) as const
    };

    const session = createFeatureSprintHeadlessSession({
      stateFilePath: stateFile,
      adapter: failingAdapter
    });
    await session.load();
    const result = await session.mutate((data) => ({
      ok: true,
      state: structuredClone(data)
    }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.code).toBe("persist_failed");
    expect(result.sessionReloaded).toBe(false);
    expect(readFileSync(stateFile, "utf8")).toBe(before);
  });

  it("fails closed on stale on-disk state", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-stale-", seed.state);
    cleanupDirs.push(stateFile);

    const sessionA = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await sessionA.load();

    const sessionB = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await sessionB.load();
    const external = await sessionB.mutate((data) => {
      const next = structuredClone(data);
      const plan = next.featureSprintPlans.find((item) => item.id === seed.planId)!;
      plan.title = "external writer";
      return { ok: true, state: next };
    });
    expect(external.ok).toBe(true);

    const stale = await sessionA.mutate((data) => ({
      ok: true,
      state: structuredClone(data)
    }));
    expect(stale.ok).toBe(false);
    if (stale.ok) {
      return;
    }
    expect(stale.code).toBe("stale_disk_snapshot");
    expect(readFileSync(stateFile, "utf8")).toContain("external writer");
  });

  it("prevents an older queued autosave from overwriting a newer synchronous mutation", async () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-headless-autosave-", seed.state);
    cleanupDirs.push(stateFile);

    let latest = structuredClone(seed.state);
    const adapter = createFileStorageAdapter(stateFile);
    const timers: Array<{ fn: () => void }> = [];

    const coordinator = createLifeHarnessPersistenceCoordinator({
      getLatestState: () => latest,
      setLatestState: (state) => {
        latest = state;
      },
      adapter,
      setTimeoutFn: ((fn: () => void) => {
        const handle = { fn };
        timers.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutFn: ((handle: unknown) => {
        const idx = timers.indexOf(handle as { fn: () => void });
        if (idx >= 0) {
          timers.splice(idx, 1);
        }
      }) as typeof clearTimeout
    });

    const session = createFeatureSprintHeadlessSession({
      stateFilePath: stateFile,
      adapter,
      coordinator
    });
    await session.load();

    coordinator.scheduleAutosave(300);
    expect(timers).toHaveLength(1);

    const mutated = await session.mutate((data) => {
      const next = structuredClone(data);
      const plan = next.featureSprintPlans.find((item) => item.id === seed.planId)!;
      plan.title = "flushed-after-autosave-scheduled";
      return { ok: true, state: next };
    });
    expect(mutated.ok).toBe(true);
    expect(coordinator.hasPendingAutosaveForTests()).toBe(false);

    timers[0]?.fn();
    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await reloaded.load();
    const plan = reloaded.read()?.featureSprintPlans.find((item) => item.id === seed.planId);
    expect(plan?.title).toBe("flushed-after-autosave-scheduled");
  });

  it("preserves execution attempts and runner history across round-trip", async () => {
    const seed = createMockKernelSprintSeed({});
    let state = seed.state;
    const claimed = claimFeatureSprintExecutionAttempt(state, {
      planId: seed.planId,
      actionId: "action-roundtrip",
      stateRevision: 1,
      profile: "codex_implementation"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    state = claimed.state;
    state.featureSprintRunnerRuns = [
      {
        id: "run-1",
        planId: seed.planId,
        stepId: "step-kernel-1",
        profile: "codex_implementation",
        status: "succeeded",
        startedAt: "2026-07-28T12:00:00.000Z",
        createdAt: "2026-07-28T12:00:00.000Z",
        updatedAt: "2026-07-28T12:00:00.000Z"
      }
    ];

    const stateFile = tempStateFile("lh-headless-roundtrip-", state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const reloaded = session.read();
    expect(reloaded?.featureSprintExecutionAttempts?.[0]?.attemptId).toBe(claimed.attempt.attemptId);
    expect(reloaded?.featureSprintRunnerRuns?.[0]?.id).toBe("run-1");
  });

  it("preserves importedReviewAttemptId and reviewCycleHandoff across round-trip", async () => {
    const seed = createMockKernelSprintSeed({});
    const state = structuredClone(seed.state);
    const plan = state.featureSprintPlans.find((item) => item.id === seed.planId)!;
    const step: HarnessFeatureSprintStep = {
      id: "step-kernel-1",
      title: "Step",
      goal: "Goal",
      status: "planned",
      acceptanceCriteria: [],
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z"
    };
    step.importedReviewAttemptId = "attempt-review-owner";
    step.reviewCycleHandoff = {
      planId: seed.planId,
      stepId: step.id,
      taskId: seed.taskId,
      clarifiedSpecRevision: 1,
      capturedFromStateRevision: 1,
      reviewStatus: "needs_changes",
      reviewVerdict: "Fix tests",
      reviewAttemptId: "attempt-review-owner",
      capturedAt: "2026-07-28T12:00:00.000Z",
      source: "launch_correction"
    };
    step.reviewCorrectionLoopStop = {
      reason: "non_converging",
      planId: seed.planId,
      taskId: seed.taskId,
      stepId: step.id,
      clarifiedSpecRevision: 1,
      correctionCycle: 2,
      importedReviewAttemptId: "attempt-review-owner",
      repeatedFindingFingerprint: "feature-review-findings/v1:12345678",
      reviewAttemptIds: ["review-3", "review-2", "attempt-review-owner"],
      detectedAt: "2026-07-28T12:01:00.000Z"
    };
    plan.steps = [step];

    const stateFile = tempStateFile("lh-headless-handoff-", state);
    cleanupDirs.push(stateFile);

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const reloadedStep = session
      .read()
      ?.featureSprintPlans.find((item) => item.id === seed.planId)
      ?.steps.find((item) => item.id === step.id);
    expect(reloadedStep?.importedReviewAttemptId).toBe("attempt-review-owner");
    expect(reloadedStep?.reviewCycleHandoff?.reviewAttemptId).toBe("attempt-review-owner");
    expect(reloadedStep?.reviewCorrectionLoopStop).toEqual(step.reviewCorrectionLoopStop);
  });

  it("hydrates older snapshots without newer optional fields", async () => {
    const minimal = {
      schemaVersion: 1,
      savedAt: "2026-07-28T12:00:00.000Z",
      data: {
        cards: createSeedState().cards,
        dailyState: createSeedState().dailyState,
        featureSprintPlans: [
          {
            id: "plan-old",
            cardId: createSeedState().cards[0]!.id,
            title: "Old",
            goal: "Old",
            status: "planning",
            acceptanceCriteria: [],
            nonGoals: [],
            constraints: [],
            steps: [{ id: "step-old", title: "S", prompt: "p", status: "draft" }],
            createdAt: "2026-07-28T12:00:00.000Z",
            updatedAt: "2026-07-28T12:00:00.000Z"
          }
        ]
      }
    };
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-old-"));
    const stateFile = join(dir, "life-harness.snapshot.json");
    cleanupDirs.push(stateFile);
    writeFileSync(stateFile, JSON.stringify(minimal, null, 2), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    const loaded = await session.load();
    expect(loaded.ok).toBe(true);
    expect(session.read()?.featureSprintPlans[0]?.id).toBe("plan-old");
  });

  it("returns typed load failures", async () => {
    const missingDir = mkdtempSync(join(tmpdir(), "lh-headless-missing-file-"));
    cleanupDirs.push(join(missingDir, "missing.json"));
    const session = createFeatureSprintHeadlessSession({
      stateFilePath: join(missingDir, "missing.json")
    });
    const loaded = await session.load();
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.error.code).toBe("missing_state_file");
  });

  it("returns hydration failure for invalid envelope content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-invalid-"));
    const stateFile = join(dir, "invalid.json");
    cleanupDirs.push(stateFile);
    writeFileSync(
      stateFile,
      JSON.stringify({ schemaVersion: 99, savedAt: "2026-07-28T12:00:00.000Z", data: {} }),
      "utf8"
    );

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    const loaded = await session.load();
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.error.code).toBe("invalid_envelope");
  });

  describe("defensive cloning (fix #2)", () => {
    it("external read mutation does not affect session or disk", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-clone-read-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();

      const leaked = session.read()!;
      leaked.featureSprintPlans[0]!.title = "unauthorized";

      await session.flush();
      const session2 = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session2.load();
      expect(session2.read()?.featureSprintPlans[0]?.title).not.toBe("unauthorized");
      expect(session.read()?.featureSprintPlans[0]?.title).not.toBe("unauthorized");
    });

    it("rejected nested mutation does not affect session or disk", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-clone-reject-", seed.state);
      cleanupDirs.push(stateFile);
      const before = readFileSync(stateFile, "utf8");

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();
      const result = await session.mutate((working) => {
        working.featureSprintPlans[0]!.title = "sneaky";
        return { ok: false, reason: "rejected" };
      });
      expect(result.ok).toBe(false);
      expect(session.read()?.featureSprintPlans[0]?.title).toBe("Kernel mock sprint");
      expect(readFileSync(stateFile, "utf8")).toBe(before);
    });

    it("accepted nested mutation persists only through returned state", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-clone-accept-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();
      const result = await session.mutate((working) => {
        working.featureSprintPlans[0]!.title = "accepted-change";
        return { ok: true, state: working };
      });
      expect(result.ok).toBe(true);
      expect(session.read()?.featureSprintPlans[0]?.title).toBe("accepted-change");
    });
  });

  describe("mutation callback exceptions (fix #3)", () => {
    it("returns typed mutation_threw when callback throws", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-throw-", seed.state);
      cleanupDirs.push(stateFile);
      const before = readFileSync(stateFile, "utf8");

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();
      const result = await session.mutate((working) => {
        working.featureSprintPlans[0]!.title = "doomed";
        throw new Error("kaboom");
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("mutation_threw");
      expect(result.message).toBe("kaboom");
      expect(session.read()?.featureSprintPlans[0]?.title).toBe("Kernel mock sprint");
      expect(readFileSync(stateFile, "utf8")).toBe(before);
    });

    it("returns typed mutation_threw when callback throws before mutating", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-throw-early-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();
      const result = await session.mutate(() => {
        throw new Error("early");
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("mutation_threw");
    });
  });

  describe("preserve last known-good on failed reload (fix #4)", () => {
    it("preserves state when reload finds malformed disk", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-reload-corrupt-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();
      const originalTitle = session.read()?.featureSprintPlans[0]?.title;

      writeFileSync(stateFile, "{corrupt", "utf8");
      const reloaded = await session.reload();
      expect(reloaded.ok).toBe(false);
      expect(session.read()?.featureSprintPlans[0]?.title).toBe(originalTitle);
    });

    it("subsequent mutation fails closed after failed reload", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-reload-mutate-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();

      writeFileSync(stateFile, "{corrupt", "utf8");
      await session.reload();

      const result = await session.mutate((data) => ({
        ok: true,
        state: structuredClone(data)
      }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("stale_disk_snapshot");
    });

    it("successful later reload replaces old state", async () => {
      const seed = createMockKernelSprintSeed({});
      const stateFile = tempStateFile("lh-headless-reload-recover-", seed.state);
      cleanupDirs.push(stateFile);

      const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
      await session.load();

      writeFileSync(stateFile, "{corrupt", "utf8");
      await session.reload();

      const newState = structuredClone(seed.state);
      newState.featureSprintPlans[0]!.title = "recovered";
      writeFileSync(stateFile, serializeEnvelope(newState), "utf8");
      const reloaded = await session.reload();
      expect(reloaded.ok).toBe(true);
      expect(session.read()?.featureSprintPlans[0]?.title).toBe("recovered");
    });
  });
});

describe(
  "feature-sprint:inspect CLI",
  () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const stateFile of cleanupDirs) {
      rmSync(join(stateFile, ".."), { recursive: true, force: true });
    }
    cleanupDirs.length = 0;
  });

  function runInspect(args: string[]) {
    return spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "services/feature-sprint-operator/inspect.ts", ...args], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, FORCE_COLOR: "0" }
    });
  }

  it("prints deterministic inspection JSON for a valid plan", () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-inspect-cli-ok-", seed.state);
    cleanupDirs.push(stateFile);

    const result = runInspect(["--plan-id", seed.planId, "--state-file", stateFile]);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.planId).toBe(seed.planId);
    expect(payload.kernelManaged).toBe(true);
    expect(payload.nextLegalAction.action).toBeTruthy();
    expect(payload.stateFile).toBe(stateFile);
    expect(existsSync(stateFile)).toBe(true);
    expect(readFileSync(stateFile, "utf8")).toContain(seed.planId);
  });

  it("fails when --state-file is missing", () => {
    const result = runInspect(["--plan-id", "plan-1"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Missing required --state-file");
  });

  it("fails when --plan-id is missing", () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-inspect-cli-no-plan-", seed.state);
    cleanupDirs.push(stateFile);
    const result = runInspect(["--state-file", stateFile]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Missing required --plan-id");
  });

  it("exits nonzero for a missing plan", () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-inspect-cli-missing-plan-", seed.state);
    cleanupDirs.push(stateFile);
    const result = runInspect(["--plan-id", "missing-plan", "--state-file", stateFile]);
    expect(result.status).toBe(1);
  });

  it("exits nonzero for malformed state", () => {
    const dir = mkdtempSync(join(tmpdir(), "lh-inspect-cli-bad-"));
    const stateFile = join(dir, "bad.json");
    cleanupDirs.push(stateFile);
    writeFileSync(stateFile, "{bad", "utf8");
    const result = runInspect(["--plan-id", "plan-1", "--state-file", stateFile]);
    expect(result.status).toBe(1);
  });

  it("rejects duplicate --plan-id", () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-inspect-cli-dup-plan-", seed.state);
    cleanupDirs.push(stateFile);
    const result = runInspect(["--plan-id", "a", "--plan-id", "b", "--state-file", stateFile]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Duplicate --plan-id");
  });

  it("rejects duplicate --state-file", () => {
    const seed = createMockKernelSprintSeed({});
    const stateFile = tempStateFile("lh-inspect-cli-dup-sf-", seed.state);
    cleanupDirs.push(stateFile);
    const result = runInspect(["--state-file", stateFile, "--state-file", stateFile, "--plan-id", "x"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Duplicate --state-file");
  });

  it("rejects unknown flags", () => {
    const result = runInspect(["--plan-id", "x", "--state-file", "y", "--unknown", "z"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Unknown flag");
  });

  it("rejects flag with missing value", () => {
    const result = runInspect(["--plan-id"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("requires a value");
  });

  it("does not execute on import", async () => {
    const { parseArgs } = await import("../../../services/feature-sprint-operator/inspect");
    expect(parseArgs).toBeTypeOf("function");
  });
  },
  30_000
);
