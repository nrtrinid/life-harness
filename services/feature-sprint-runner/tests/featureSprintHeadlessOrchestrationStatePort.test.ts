import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDurableLaunchReadyDogfoodState } from "../../../src/dogfood/featureSprintDurableLaunchSeed";
import { getFeatureSprintExecutionAttempt } from "../../../src/core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../../src/core/featureSprintNextLegalAction";
import type {
  FeatureSprintRunnerRequest,
  FeatureSprintRunnerResponse
} from "../../../src/core/featureSprintRunner";
import { serializeEnvelope } from "../../../src/storage/persistence";
import { createFeatureSprintHeadlessSession } from "../../../src/state/lifeHarness/featureSprintHeadlessSession";
import { createFeatureSprintWorkerOrchestration } from "../../../src/state/lifeHarness/featureSprintWorkerOrchestration";
import { createFeatureSprintUiOrchestrationStatePort } from "../../../src/state/lifeHarness/featureSprintUiOrchestrationStatePort";
import { createFeatureSprintHeadlessOrchestrationStatePort } from "../../feature-sprint-operator/featureSprintHeadlessOrchestrationStatePort";

function okResponse(request: FeatureSprintRunnerRequest, outputText: string): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: request.profile,
    outputText,
    startedAt: "2026-07-29T12:00:00.000Z",
    completedAt: "2026-07-29T12:01:00.000Z",
    runId: "runner-run-headless",
    workspaceBinding: request.workspaceBinding,
    worktreePath: request.workspaceBinding?.worktreePath,
    branchName: request.workspaceBinding?.branchName
  };
}

describe("headless orchestration state port integration", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    for (const stateFile of cleanup) {
      rmSync(join(stateFile, ".."), { recursive: true, force: true });
    }
    cleanup.length = 0;
  });

  it("launches implementation through shared orchestration without React", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-orch"
    });
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-orch-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    const loaded = await session.load();
    expect(loaded.ok).toBe(true);

    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const runner = {
      reserveWorkspace: vi.fn(async (request: { repoPath: string }) => ({
        ok: true as const,
        workspaceBinding: {
          repoPath: request.repoPath,
          worktreePath: "C:/tmp/life-harness-feature-worktrees/headless-orch",
          branchName: "life-harness/headless-orch"
        }
      })),
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        await Promise.resolve();
        expect(request.attemptId).toBeTruthy();
        expect(request.attemptBinding?.planId).toBe(seed.planId);
        const beforeTransport = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
        await beforeTransport.load();
        const persistedBeforeTransport = beforeTransport.read()!;
        const attemptBeforeTransport = getFeatureSprintExecutionAttempt(
          persistedBeforeTransport,
          request.attemptId!
        );
        expect(attemptBeforeTransport?.status).toBe("running");
        expect(attemptBeforeTransport?.historyRunId).toBeTruthy();
        expect(
          persistedBeforeTransport.featureSprintRunnerRuns.find(
            (run) => run.id === attemptBeforeTransport?.historyRunId
          )?.status
        ).toBe("running");
        return okResponse(request, "headless implementation output");
      }),
      getAttemptStatus: vi.fn()
    };

    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-headless-1"
    });

    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    expect("action" in next && next.action === "launch_implementation").toBe(true);
    if (!("action" in next)) return;

    const result = await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attemptId).toBe("attempt-headless-1");
    expect(result.outputText).toContain("headless implementation output");

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await reloaded.load();
    const attempt = getFeatureSprintExecutionAttempt(reloaded.read()!, "attempt-headless-1");
    expect(attempt?.status).toBe("response_received");
    expect(attempt?.historyRunId).toBeTruthy();
    expect(attempt?.result?.outputText).toBe("headless implementation output");
    expect(
      reloaded.read()!.featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)
        ?.status
    ).toBe("succeeded");
  });

  it("executes mutation against the session callback snapshot and returns generic value", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-callback"
    });
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-callback-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const earlier = await port.read();
    expect(earlier.ok).toBe(true);

    await session.mutate((current) => {
      const next = structuredClone(current);
      next.cards[0]!.title = "session-authoritative";
      return { ok: true, state: next };
    });

    let callbackTitle: string | undefined;
    const result = await port.mutate((current) => {
      callbackTitle = current.cards[0]?.title;
      const next = structuredClone(current);
      next.cards[0]!.nextTinyAction = "persisted from callback";
      return { ok: true, state: next, value: { token: "survived" } };
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(callbackTitle).toBe("session-authoritative");
    expect(result.value).toEqual({ token: "survived" });

    const reloaded = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await reloaded.load();
    expect(reloaded.read()!.cards[0]?.title).toBe("session-authoritative");
    expect(reloaded.read()!.cards[0]?.nextTinyAction).toBe("persisted from callback");
  });

  it("preserves mutation rejection detail without persisting", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-rejection"
    });
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-rejection-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const before = structuredClone(session.read());
    const result = await port.mutate(() => ({
      ok: false,
      code: "exact_rejection",
      message: "rejected"
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("mutation_rejected");
    expect(result.detailCode).toBe("exact_rejection");
    expect(session.read()).toEqual(before);
  });

  it("maps a thrown session mutation callback without persisting", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-throw"
    });
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-throw-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const session = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await session.load();
    const port = createFeatureSprintHeadlessOrchestrationStatePort(session);
    const before = structuredClone(session.read());
    const result = await port.mutate(() => {
      throw new Error("scripted callback failure");
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("mutation_threw");
    expect(result.message).toContain("scripted callback failure");
    expect(session.read()).toEqual(before);
  });

  it("maps stale snapshot failures from the headless session", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-headless-stale"
    });
    const dir = mkdtempSync(join(tmpdir(), "lh-headless-stale-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");

    const sessionA = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await sessionA.load();
    const sessionB = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await sessionB.load();

    await sessionB.mutate((data) => {
      const next = structuredClone(data);
      next.cards[0]!.title = "external";
      return { ok: true, state: next };
    });

    const port = createFeatureSprintHeadlessOrchestrationStatePort(sessionA);
    const result = await port.mutate((current) => ({
      ok: true,
      state: current,
      value: null
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("stale_disk_snapshot");
  });

  it("maps equivalent UI and headless claim persistence failures to claim_persist_failed", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-adapter-parity"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    const runner = {
      reserveWorkspace: vi.fn(),
      run: vi.fn(),
      getAttemptStatus: vi.fn()
    };

    let uiState = structuredClone(seed.state);
    const uiPort = createFeatureSprintUiOrchestrationStatePort({
      getState: () => uiState,
      persistSync: () => false,
      commitState: (state) => {
        uiState = state;
      }
    });
    const uiResult = await createFeatureSprintWorkerOrchestration({
      state: uiPort,
      runner,
      createAttemptId: () => "attempt-ui-parity"
    }).launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    const dir = mkdtempSync(join(tmpdir(), "lh-adapter-parity-"));
    const stateFile = join(dir, "state.json");
    cleanup.push(stateFile);
    writeFileSync(stateFile, serializeEnvelope(seed.state), "utf8");
    const sessionA = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    const sessionB = createFeatureSprintHeadlessSession({ stateFilePath: stateFile });
    await sessionA.load();
    await sessionB.load();
    await sessionB.mutate((current) => {
      const changed = structuredClone(current);
      changed.cards[0]!.title = "external parity writer";
      return { ok: true, state: changed };
    });
    const headlessResult = await createFeatureSprintWorkerOrchestration({
      state: createFeatureSprintHeadlessOrchestrationStatePort(sessionA),
      runner,
      createAttemptId: () => "attempt-headless-parity"
    }).launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    expect(uiResult.ok).toBe(false);
    expect(headlessResult.ok).toBe(false);
    if (uiResult.ok || headlessResult.ok) return;
    expect(uiResult.code).toBe("claim_persist_failed");
    expect(headlessResult.code).toBe("claim_persist_failed");
    expect(uiResult.statePortCode).toBe("persist_failed");
    expect(headlessResult.statePortCode).toBe("stale_snapshot");
    expect(runner.run).not.toHaveBeenCalled();
  });
});
