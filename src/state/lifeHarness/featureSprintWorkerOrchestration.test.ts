import { describe, expect, it, vi } from "vitest";

import { createDurableLaunchReadyDogfoodState } from "../../dogfood/featureSprintDurableLaunchSeed";
import { createDurableReviewReadyDogfoodState } from "../../dogfood/featureSprintDurableReviewLaunchSeed";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type {
  FeatureSprintAttemptStatusResponse,
  FeatureSprintRunnerRequest,
  FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import { getFeatureSprintExecutionAttempt } from "../../core/featureSprintExecutionAttempt";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import * as featureSprintOrchestrator from "../../core/featureSprintOrchestrator";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import {
  createDurableLaunchMutex,
  createFeatureSprintWorkerOrchestration as createWorkerOrchestration,
  type FeatureSprintWorkerRunnerPort
} from "./featureSprintWorkerOrchestration";

type ScriptedFailure = {
  at: number;
  code: "stale_disk_snapshot" | "persist_failed" | "mutation_threw" | "session_not_loaded";
};

function createMemoryPort(
  initial: LifeHarnessData,
  failures: ScriptedFailure[] = []
): FeatureSprintOrchestrationStatePort & {
  getRaw: () => LifeHarnessData;
  setRaw: (next: LifeHarnessData) => void;
  getMutationCount: () => number;
  resetMutationCount: () => void;
} {
  let state = structuredClone(initial);
  let mutationCount = 0;
  return {
    getRaw: () => state,
    setRaw: (next) => {
      state = structuredClone(next);
    },
    getMutationCount: () => mutationCount,
    resetMutationCount: () => {
      mutationCount = 0;
    },
    async read() {
      return { ok: true, state: structuredClone(state) };
    },
    async mutate(operation) {
      mutationCount += 1;
      const failure = failures.find((item) => item.at === mutationCount);
      if (failure) {
        return {
          ok: false,
          code: failure.code,
          message: `scripted ${failure.code} at mutation ${mutationCount}`
        };
      }
      const proposed = operation(structuredClone(state));
      if (!proposed.ok) {
        return {
          ok: false,
          code: "mutation_rejected",
          message: proposed.message,
          detailCode: proposed.code
        };
      }
      state = proposed.state;
      return { ok: true, persisted: true, state, value: proposed.value };
    }
  };
}

function structuredFailure(
  profile: FeatureSprintRunnerResponse["profile"]
): FeatureSprintRunnerResponse {
  return {
    ok: false,
    profile,
    error: "provider rejected request",
    failureClass: "agent",
    terminationReason: "agent_nonzero_exit",
    startedAt: "2026-07-29T12:00:00.000Z",
    completedAt: "2026-07-29T12:01:00.000Z",
    runId: "runner-run-rejected"
  };
}

function ambiguousFailure(
  profile: FeatureSprintRunnerResponse["profile"]
): FeatureSprintRunnerResponse {
  return {
    ok: false,
    profile,
    error: "Feature Sprint runner is unreachable.",
    startedAt: "2026-07-29T12:00:00.000Z",
    completedAt: "2026-07-29T12:01:00.000Z"
  };
}

function okResponse(
  profile: FeatureSprintRunnerResponse["profile"],
  outputText: string
): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile,
    outputText,
    startedAt: "2026-07-29T12:00:00.000Z",
    completedAt: "2026-07-29T12:01:00.000Z",
    runId: "runner-run-1"
  };
}

type TestRunnerPort = Pick<FeatureSprintWorkerRunnerPort, "run" | "getAttemptStatus"> &
  Partial<Pick<FeatureSprintWorkerRunnerPort, "reserveWorkspace">>;

const testWorkspaceByAttempt = new Map<
  string,
  NonNullable<FeatureSprintRunnerRequest["workspaceBinding"]>
>();

/** Gives legacy mocks the same reserve-and-echo behavior as the HTTP adapter. */
function createFeatureSprintWorkerOrchestration(
  options: Omit<Parameters<typeof createWorkerOrchestration>[0], "runner"> & {
    runner: TestRunnerPort;
  }
) {
  const reserveWorkspace =
    options.runner.reserveWorkspace ??
    vi.fn(async (request) => ({
      ok: true as const,
      workspaceBinding: {
        repoPath: request.repoPath.replace(/\\/g, "/"),
        worktreePath: "C:/tmp/life-harness-feature-worktrees/test-worktree",
        branchName: "life-harness/test-worktree"
      }
    }));
  return createWorkerOrchestration({
    ...options,
    runner: {
      reserveWorkspace,
      run: async (request) => {
        if (request.attemptId && request.workspaceBinding) {
          testWorkspaceByAttempt.set(request.attemptId, request.workspaceBinding);
        }
        const response = await options.runner.run(request);
        return request.workspaceBinding && request.profile.endsWith("_implementation")
          ? {
              ...response,
              workspaceBinding: response.workspaceBinding ?? request.workspaceBinding,
              worktreePath: response.worktreePath ?? request.workspaceBinding.worktreePath,
              branchName: response.branchName ?? request.workspaceBinding.branchName
            }
          : response;
      },
      getAttemptStatus: async (attemptId) => {
        const status = await options.runner.getAttemptStatus(attemptId);
        const workspaceBinding = testWorkspaceByAttempt.get(attemptId);
        if (!workspaceBinding) return status;
        return {
          ...status,
          workspaceBinding: status.workspaceBinding ?? workspaceBinding,
          result:
            status.result && status.result.profile.endsWith("_implementation")
              ? {
                  ...status.result,
                  workspaceBinding: status.result.workspaceBinding ?? workspaceBinding,
                  worktreePath: status.result.worktreePath ?? workspaceBinding.worktreePath,
                  branchName: status.result.branchName ?? workspaceBinding.branchName
                }
              : status.result
        };
      }
    }
  });
}

describe("createFeatureSprintWorkerOrchestration", () => {
  it.each([
    ["claimed", 2, "launching_persist_failed"],
    ["launching", 3, "workspace_binding_failed"]
  ] as const)(
    "resumes an exact pre-transport %s attempt after restart",
    async (expectedStatus, failAt, expectedCode) => {
      const seed = createDurableLaunchReadyDogfoodState({
        repoPath: "C:/tmp/life-harness-pretransport-resume"
      });
      const port = createMemoryPort(seed.state, [
        { at: failAt, code: "persist_failed" }
      ]);
      const runner = {
        run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
          okResponse(request.profile, "resumed exact pre-transport attempt")
        ),
        getAttemptStatus: vi.fn()
      };
      const first = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => "attempt-pretransport-resume"
      });
      const next = getNextFeatureSprintLegalAction(port.getRaw(), seed.planId);
      if (!("action" in next)) throw new Error(next.error);
      const interrupted = await first.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_implementation",
        runnerAgent: "codex"
      });
      expect(interrupted.ok).toBe(false);
      if (!interrupted.ok) expect(interrupted.code).toBe(expectedCode);
      expect(
        getFeatureSprintExecutionAttempt(
          port.getRaw(),
          "attempt-pretransport-resume"
        )?.status
      ).toBe(expectedStatus);
      expect(runner.run).not.toHaveBeenCalled();

      const restarted = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => "must-not-create-another-attempt"
      });
      const resumed = await restarted.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_implementation",
        runnerAgent: "codex",
        resumeAttemptId: "attempt-pretransport-resume"
      });
      expect(resumed.ok).toBe(true);
      expect(runner.run).toHaveBeenCalledOnce();
      expect(
        (port.getRaw().featureSprintExecutionAttempts ?? []).filter(
          (attempt) => attempt.actionId === next.actionId
        )
      ).toHaveLength(1);
      expect(port.getRaw().featureSprintRunnerRuns).toHaveLength(1);
    }
  );

  it("persists binding and history before runner launch, then marks running", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-orch"
    });
    const port = createMemoryPort(seed.state);
    const calls: string[] = [];
    let seenRequest: FeatureSprintRunnerRequest | undefined;

    const runner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) => {
        calls.push("run");
        seenRequest = request;
        const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), request.attemptId!);
        expect(attempt?.status).toBe("launching");
        expect(attempt?.historyRunId).toBeTruthy();
        expect(
          port.getRaw().featureSprintRunnerRuns.some((run) => run.id === attempt?.historyRunId)
        ).toBe(true);
        return okResponse(request.profile, "implementation done");
      }),
      getAttemptStatus: vi.fn()
    };

    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-orch-1"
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
    expect(runner.run).toHaveBeenCalledOnce();
    expect(calls).toEqual(["run"]);
    expect(seenRequest?.attemptId).toBe("attempt-orch-1");
    expect(seenRequest?.attemptBinding?.planId).toBe(seed.planId);
    expect(seenRequest?.attemptBinding?.actionId).toBe(next.actionId);

    const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), "attempt-orch-1");
    expect(attempt?.status).toBe("response_received");
    expect(attempt?.historyRunId).toBeTruthy();
    const history = port.getRaw().featureSprintRunnerRuns.find(
      (run) => run.id === attempt?.historyRunId
    );
    expect(history?.status).toBe("succeeded");
  });

  it("rejects stale action without claiming or calling the runner", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-orch"
    });
    const port = createMemoryPort(seed.state);
    const runner = { run: vi.fn(), getAttemptStatus: vi.fn() };
    const orch = createFeatureSprintWorkerOrchestration({ state: port, runner });

    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;

    const result = await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision - 1,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("stale_action");
    expect(runner.run).not.toHaveBeenCalled();
    expect(port.getRaw().featureSprintExecutionAttempts ?? []).toHaveLength(0);
  });

  it("releases mutex on failure paths", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-orch"
    });
    const port = createMemoryPort(seed.state);
    const mutex = createDurableLaunchMutex();
    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner: { run: vi.fn(), getAttemptStatus: vi.fn() },
      mutex
    });

    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;

    await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision - 1,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    expect(mutex.current).toBe(false);
  });

  it("recover uses status lookup only and never launches", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-orch"
    });
    const port = createMemoryPort(seed.state);
    const runner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-orch-1",
          status: "completed",
          result: okResponse("codex_implementation", "first")
        })
      )
    };

    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-orch-1"
    });

    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;

    // Launch with a delayed runner so we can intercept — instead seed via launch then recover.
    runner.run.mockImplementation(async (request: FeatureSprintRunnerRequest) =>
      okResponse(request.profile, "first")
    );
    const launched = await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    expect(launched.ok).toBe(true);

    const recovered = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-orch-1"
    });
    expect(recovered.ok).toBe(true);
    expect(runner.getAttemptStatus).toHaveBeenCalledWith("attempt-orch-1");
    // recover must not call run again
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("identity conflict on recover mutates nothing", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-orch"
    });
    const port = createMemoryPort(seed.state);
    const runner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        okResponse(request.profile, "first")
      ),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: false,
          attemptId: "other-id",
          status: "identity_conflict",
          identityConflict: true,
          error: "identity conflict"
        })
      )
    };
    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-orch-1"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    const before = structuredClone(port.getRaw());
    const recovered = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-orch-1"
    });
    expect(recovered.ok).toBe(false);
    if (recovered.ok) return;
    expect(recovered.code).toBe("identity_conflict");
    expect(port.getRaw()).toEqual(before);
  });

  it.each([
    ["claim stale", 1, "stale_disk_snapshot", "claim_persist_failed", 0, undefined],
    ["claim persist", 1, "persist_failed", "claim_persist_failed", 0, undefined],
    ["launching", 2, "persist_failed", "launching_persist_failed", 0, "claimed"],
    ["workspace binding", 3, "stale_disk_snapshot", "workspace_binding_failed", 0, "launching"],
    ["running", 5, "stale_disk_snapshot", "running_persist_failed", 1, "launching"],
    ["attachment", 6, "persist_failed", "response_attach_failed", 1, "running"],
    ["completion", 7, "stale_disk_snapshot", "history_complete_failed", 1, "response_received"]
  ] as const)(
    "maps %s state-port failure to its exact stage and stops later work",
    async (_stage, at, portCode, expectedCode, expectedRunnerCalls, expectedStatus) => {
      const seed = createDurableLaunchReadyDogfoodState({
        repoPath: "C:/tmp/life-harness-stage-failure"
      });
      const port = createMemoryPort(seed.state, [{ at, code: portCode }]);
      const runner = {
        run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
          okResponse(request.profile, "stage response")
        ),
        getAttemptStatus: vi.fn()
      };
      const orch = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => "attempt-stage-failure"
      });
      const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
      if (!("action" in next)) return;

      const result = await orch.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_implementation",
        runnerAgent: "codex"
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(expectedCode);
      expect(result.statePortCode).toBe(
        portCode === "stale_disk_snapshot" ? "stale_snapshot" : "persist_failed"
      );
      expect(runner.run).toHaveBeenCalledTimes(expectedRunnerCalls);
      const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), "attempt-stage-failure");
      expect(attempt?.status).toBe(expectedStatus);
      if (at <= 4) {
        expect(port.getRaw().featureSprintRunnerRuns).toHaveLength(0);
      }
    }
  );

  it("returns structured runner rejection after persisting exact failed attempt and history", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-runner-rejected"
    });
    const port = createMemoryPort(seed.state);
    const runner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        structuredFailure(request.profile)
      ),
      getAttemptStatus: vi.fn()
    };
    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-rejected"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;

    const result = await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("runner_rejected");
    expect(result.attemptId).toBe("attempt-rejected");
    expect(result.response?.ok).toBe(false);
    expect(result.responseDurable).toBe(true);
    expect(runner.run).toHaveBeenCalledOnce();
    const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), "attempt-rejected");
    expect(attempt?.status).toBe("failed");
    expect(attempt?.result?.error).toBe("provider rejected request");
    expect(
      port.getRaw().featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)?.status
    ).toBe("failed");
    expect(port.getRaw().featureSprintExecutionAttempts).toHaveLength(1);
  });

  it.each(["unknown", "interrupted", "claimed", "running", "completed", "failed"] as const)(
    "rejects mismatched returned attemptId for %s without any mutation",
    async (status) => {
      const seed = createDurableLaunchReadyDogfoodState({
        repoPath: "C:/tmp/life-harness-recovery-identity"
      });
      const port = createMemoryPort(seed.state);
      const runner = {
        run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
          okResponse(request.profile, "first")
        ),
        getAttemptStatus: vi.fn(
          async (): Promise<FeatureSprintAttemptStatusResponse> => ({
            ok: status === "completed",
            attemptId: "other-attempt",
            status,
            result:
              status === "completed" || status === "failed"
                ? okResponse("codex_implementation", "wrong attempt")
                : undefined
          })
        )
      };
      const orch = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => "attempt-identity"
      });
      const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
      if (!("action" in next)) return;
      await orch.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_implementation",
        runnerAgent: "codex"
      });

      const before = structuredClone(port.getRaw());
      const mutationCount = port.getMutationCount();
      const result = await orch.recover({
        planId: seed.planId,
        attemptId: "attempt-identity"
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("identity_conflict");
      expect(port.getMutationCount()).toBe(mutationCount);
      expect(port.getRaw()).toEqual(before);
      expect(runner.run).toHaveBeenCalledTimes(1);
      expect(port.getRaw().featureSprintRunnerRuns).toHaveLength(
        before.featureSprintRunnerRuns.length
      );
    }
  );

  it.each(["unknown", "interrupted"] as const)(
    "preserves recovered success idempotently after later %s status",
    async (lateStatus) => {
      const seed = createDurableLaunchReadyDogfoodState({
        repoPath: "C:/tmp/life-harness-preserved-recovery"
      });
      const port = createMemoryPort(seed.state);
      let status: FeatureSprintAttemptStatusResponse = {
        ok: true,
        attemptId: "attempt-preserved",
        status: "completed",
        result: okResponse("codex_implementation", "journal success")
      };
      const runner = {
        run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
          ambiguousFailure(request.profile)
        ),
        getAttemptStatus: vi.fn(async () => status)
      };
      const orch = createFeatureSprintWorkerOrchestration({
        state: port,
        runner,
        createAttemptId: () => "attempt-preserved"
      });
      const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
      if (!("action" in next)) return;
      const launched = await orch.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_implementation",
        runnerAgent: "codex"
      });
      expect(launched.ok).toBe(false);

      const recovered = await orch.recover({
        planId: seed.planId,
        attemptId: "attempt-preserved"
      });
      expect(recovered.ok).toBe(true);
      const persisted = structuredClone(port.getRaw());
      const historyCount = persisted.featureSprintRunnerRuns.length;

      const reloadedPort = createMemoryPort(persisted);
      status = {
        ok: false,
        attemptId: "attempt-preserved",
        status: lateStatus,
        error: `late ${lateStatus}`
      };
      const reloadedRunner = {
        run: vi.fn(),
        getAttemptStatus: vi.fn(async () => status)
      };
      const reloadedOrch = createFeatureSprintWorkerOrchestration({
        state: reloadedPort,
        runner: reloadedRunner
      });
      const preserved = await reloadedOrch.recover({
        planId: seed.planId,
        attemptId: "attempt-preserved"
      });
      expect(preserved.ok).toBe(true);
      if (!preserved.ok) return;
      expect(preserved.code).toBe("preserved_success");
      expect(reloadedPort.getRaw()).toEqual(persisted);
      expect(
        getFeatureSprintExecutionAttempt(reloadedPort.getRaw(), "attempt-preserved")?.status
      ).toBe("response_received");
      expect(reloadedPort.getRaw().featureSprintRunnerRuns).toHaveLength(historyCount);
      expect(
        reloadedPort.getRaw().featureSprintRunnerRuns.find(
          (run) =>
            run.id ===
            getFeatureSprintExecutionAttempt(reloadedPort.getRaw(), "attempt-preserved")
              ?.historyRunId
        )?.status
      ).toBe("succeeded");
      expect(reloadedRunner.run).not.toHaveBeenCalled();
    }
  );

  it("replays an identical completed implementation recovery after reload without mutation", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-completed-replay"
    });
    const resultEnvelope = okResponse("codex_implementation", "journal success");
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-completed-replay",
          status: "completed",
          result: resultEnvelope
        })
      )
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-completed-replay"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    const firstRecovery = await launchOrch.recover({
      planId: seed.planId,
      attemptId: "attempt-completed-replay"
    });
    expect(firstRecovery.ok).toBe(true);

    const persisted = structuredClone(launchPort.getRaw());
    const beforeAttempt = getFeatureSprintExecutionAttempt(
      persisted,
      "attempt-completed-replay"
    );
    const beforeHistory = persisted.featureSprintRunnerRuns.find(
      (run) => run.id === beforeAttempt?.historyRunId
    );
    const reloadedPort = createMemoryPort(persisted);
    const reloadedRunner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-completed-replay",
          status: "completed",
          result: structuredClone(resultEnvelope)
        })
      )
    };
    const reloadedOrch = createFeatureSprintWorkerOrchestration({
      state: reloadedPort,
      runner: reloadedRunner
    });

    const replayed = await reloadedOrch.recover({
      planId: seed.planId,
      attemptId: "attempt-completed-replay"
    });

    expect(replayed.ok).toBe(true);
    if (!replayed.ok) return;
    expect(replayed.code).toBe("preserved_success");
    expect(reloadedPort.getMutationCount()).toBe(0);
    expect(reloadedPort.getRaw()).toEqual(persisted);
    expect(reloadedRunner.getAttemptStatus).toHaveBeenCalledOnce();
    expect(reloadedRunner.run).not.toHaveBeenCalled();
    const afterAttempt = getFeatureSprintExecutionAttempt(
      reloadedPort.getRaw(),
      "attempt-completed-replay"
    );
    const afterHistory = reloadedPort
      .getRaw()
      .featureSprintRunnerRuns.find((run) => run.id === afterAttempt?.historyRunId);
    expect(reloadedPort.getRaw().featureSprintExecutionAttempts).toHaveLength(
      (persisted.featureSprintExecutionAttempts ?? []).length
    );
    expect(reloadedPort.getRaw().featureSprintRunnerRuns).toHaveLength(
      persisted.featureSprintRunnerRuns.length
    );
    expect(afterAttempt?.status).toBe("response_received");
    expect(afterAttempt?.result).toEqual(beforeAttempt?.result);
    expect(afterAttempt?.historyRunId).toBe(beforeAttempt?.historyRunId);
    expect(afterAttempt?.responseReceivedAt).toBe(beforeAttempt?.responseReceivedAt);
    expect(afterAttempt?.updatedAt).toBe(beforeAttempt?.updatedAt);
    expect(afterHistory?.status).toBe("succeeded");
    expect(afterHistory?.updatedAt).toBe(beforeHistory?.updatedAt);
  });

  it("replays an identical completed review recovery after staged reload without mutation", async () => {
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-review-completed-replay"
    });
    const resultEnvelope = okResponse("codex_review", "review verdict packet");
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-review-completed-replay",
          status: "completed",
          result: resultEnvelope
        })
      )
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-review-completed-replay"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });
    const firstRecovery = await launchOrch.recover({
      planId: seed.planId,
      attemptId: "attempt-review-completed-replay"
    });
    expect(firstRecovery.ok).toBe(true);

    const persisted = structuredClone(launchPort.getRaw());
    const beforeAttempt = getFeatureSprintExecutionAttempt(
      persisted,
      "attempt-review-completed-replay"
    );
    const beforeHistory = persisted.featureSprintRunnerRuns.find(
      (run) => run.id === beforeAttempt?.historyRunId
    );
    const beforeStep = persisted.featureSprintPlans
      .find((plan) => plan.id === seed.planId)
      ?.steps.find((step) => step.id === seed.stepId);
    expect(beforeStep?.reviewVerdict).toBe("review verdict packet");

    const reloadedPort = createMemoryPort(persisted);
    const reloadedRunner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-review-completed-replay",
          status: "completed",
          result: structuredClone(resultEnvelope)
        })
      )
    };
    const reloadedOrch = createFeatureSprintWorkerOrchestration({
      state: reloadedPort,
      runner: reloadedRunner
    });

    const replayed = await reloadedOrch.recover({
      planId: seed.planId,
      attemptId: "attempt-review-completed-replay"
    });

    expect(replayed.ok).toBe(true);
    if (!replayed.ok) return;
    expect(replayed.code).toBe("preserved_success");
    expect(replayed.reviewStagedOnStepId).toBe(seed.stepId);
    expect(reloadedPort.getMutationCount()).toBe(0);
    expect(reloadedPort.getRaw()).toEqual(persisted);
    expect(reloadedRunner.getAttemptStatus).toHaveBeenCalledOnce();
    expect(reloadedRunner.run).not.toHaveBeenCalled();
    const afterAttempt = getFeatureSprintExecutionAttempt(
      reloadedPort.getRaw(),
      "attempt-review-completed-replay"
    );
    const afterHistory = reloadedPort
      .getRaw()
      .featureSprintRunnerRuns.find((run) => run.id === afterAttempt?.historyRunId);
    const afterStep = reloadedPort
      .getRaw()
      .featureSprintPlans.find((plan) => plan.id === seed.planId)
      ?.steps.find((step) => step.id === seed.stepId);
    expect(reloadedPort.getRaw().featureSprintExecutionAttempts).toHaveLength(
      (persisted.featureSprintExecutionAttempts ?? []).length
    );
    expect(reloadedPort.getRaw().featureSprintRunnerRuns).toHaveLength(
      persisted.featureSprintRunnerRuns.length
    );
    expect(afterAttempt?.status).toBe("response_received");
    expect(afterAttempt?.result).toEqual(resultEnvelope);
    expect(afterAttempt?.historyRunId).toBe(beforeAttempt?.historyRunId);
    expect(afterAttempt?.responseReceivedAt).toBe(beforeAttempt?.responseReceivedAt);
    expect(afterAttempt?.updatedAt).toBe(beforeAttempt?.updatedAt);
    expect(afterHistory?.status).toBe("succeeded");
    expect(afterHistory?.updatedAt).toBe(beforeHistory?.updatedAt);
    expect(afterStep?.reviewVerdict).toBe(beforeStep?.reviewVerdict);
    expect(afterStep?.updatedAt).toBe(beforeStep?.updatedAt);
  });

  it("fails closed when a completed result conflicts with persisted success", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-completed-conflict"
    });
    const resultEnvelope = okResponse("codex_implementation", "journal success");
    const port = createMemoryPort(seed.state);
    let statusResult = resultEnvelope;
    const runner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-completed-conflict",
          status: "completed",
          result: statusResult
        })
      )
    };
    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-completed-conflict"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-completed-conflict"
    });
    const persisted = structuredClone(port.getRaw());
    port.resetMutationCount();
    statusResult = { ...resultEnvelope, outputText: "different completed result" };

    const conflicted = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-completed-conflict"
    });

    expect(conflicted.ok).toBe(false);
    if (conflicted.ok) return;
    expect(conflicted.code).toBe("identity_conflict");
    expect(port.getMutationCount()).toBe(0);
    expect(port.getRaw()).toEqual(persisted);
    expect(runner.run).toHaveBeenCalledOnce();
  });

  it("preserves recovered success over a later transport-failure result", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-late-transport"
    });
    const port = createMemoryPort(seed.state);
    let status: FeatureSprintAttemptStatusResponse = {
      ok: true,
      attemptId: "attempt-late-transport",
      status: "completed",
      result: okResponse("codex_implementation", "journal success")
    };
    const runner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn(async () => status)
    };
    const orch = createFeatureSprintWorkerOrchestration({
      state: port,
      runner,
      createAttemptId: () => "attempt-late-transport"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await orch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });
    await orch.recover({ planId: seed.planId, attemptId: "attempt-late-transport" });
    const before = structuredClone(port.getRaw());
    status = {
      ok: false,
      attemptId: "attempt-late-transport",
      status: "failed",
      result: ambiguousFailure("codex_implementation")
    };

    const late = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-late-transport"
    });
    expect(late.ok).toBe(true);
    expect(port.getRaw()).toEqual(before);
    expect(runner.run).toHaveBeenCalledOnce();
  });

  it("maps recovery persistence failure without relaunching or changing durable state", async () => {
    const seed = createDurableLaunchReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-recovery-persist"
    });
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn()
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-recovery-persist"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_implementation",
      runnerAgent: "codex"
    });

    const persisted = structuredClone(launchPort.getRaw());
    const recoveryPort = createMemoryPort(persisted, [
      { at: 1, code: "stale_disk_snapshot" }
    ]);
    const recoveryRunner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-recovery-persist",
          status: "completed",
          result: okResponse("codex_implementation", "recovered")
        })
      )
    };
    const recoveryOrch = createFeatureSprintWorkerOrchestration({
      state: recoveryPort,
      runner: recoveryRunner
    });
    const result = await recoveryOrch.recover({
      planId: seed.planId,
      attemptId: "attempt-recovery-persist"
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("recovery_persist_failed");
    expect(result.statePortCode).toBe("stale_snapshot");
    expect(recoveryPort.getRaw()).toEqual(persisted);
    expect(recoveryRunner.run).not.toHaveBeenCalled();
  });

  it.each([
    ["missing attempt-owned step", "step"],
    ["missing attempt-owned plan", "plan"]
  ] as const)(
    "keeps recovered review response/history durable when staging fails for %s",
    async (_label, remove) => {
      const seed = createDurableReviewReadyDogfoodState({
        repoPath: "C:/tmp/life-harness-review-stage"
      });
      const launchPort = createMemoryPort(seed.state);
      const launchRunner = {
        run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
          ambiguousFailure(request.profile)
        ),
        getAttemptStatus: vi.fn()
      };
      const launchOrch = createFeatureSprintWorkerOrchestration({
        state: launchPort,
        runner: launchRunner,
        createAttemptId: () => "attempt-review-stage"
      });
      const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
      if (!("action" in next)) return;
      await launchOrch.launch({
        planId: seed.planId,
        expectedActionId: next.actionId,
        expectedStateRevision: next.stateRevision,
        expectedAction: "launch_review",
        runnerAgent: "codex"
      });

      const broken = structuredClone(launchPort.getRaw());
      broken.featureSprintPlans =
        remove === "plan"
          ? broken.featureSprintPlans.filter((plan) => plan.id !== seed.planId)
          : broken.featureSprintPlans.map((plan) =>
              plan.id === seed.planId
                ? { ...plan, steps: plan.steps.filter((step) => step.id !== seed.stepId) }
                : plan
            );
      const port = createMemoryPort(broken);
      const runner = {
        run: vi.fn(),
        getAttemptStatus: vi.fn(
          async (): Promise<FeatureSprintAttemptStatusResponse> => ({
            ok: true,
            attemptId: "attempt-review-stage",
            status: "completed",
            result: okResponse("codex_review", "review verdict packet")
          })
        )
      };
      const orch = createFeatureSprintWorkerOrchestration({ state: port, runner });
      const result = await orch.recover({
        planId: seed.planId,
        attemptId: "attempt-review-stage"
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("review_stage_failed");
      expect(result.responseDurable).toBe(true);
      const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), "attempt-review-stage");
      expect(attempt?.status).toBe("response_received");
      expect(attempt?.result?.outputText).toBe("review verdict packet");
      expect(
        port.getRaw().featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)
          ?.status
      ).toBe("succeeded");
      expect(runner.run).not.toHaveBeenCalled();
      const historyCount = port.getRaw().featureSprintRunnerRuns.length;
      const retried = await orch.recover({
        planId: seed.planId,
        attemptId: "attempt-review-stage"
      });
      expect(retried.ok).toBe(false);
      expect(port.getRaw().featureSprintRunnerRuns).toHaveLength(historyCount);
    }
  );

  it("reports review staging persistence failure after response/history are already durable", async () => {
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-review-stage-persist"
    });
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn()
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-review-stage-persist"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });

    const port = createMemoryPort(launchPort.getRaw(), [{ at: 2, code: "persist_failed" }]);
    const runner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-review-stage-persist",
          status: "completed",
          result: okResponse("codex_review", "review output")
        })
      )
    };
    const orch = createFeatureSprintWorkerOrchestration({ state: port, runner });
    const result = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-review-stage-persist"
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("review_stage_failed");
    expect(result.statePortCode).toBe("persist_failed");
    expect(result.responseDurable).toBe(true);
    const attempt = getFeatureSprintExecutionAttempt(port.getRaw(), "attempt-review-stage-persist");
    expect(attempt?.status).toBe("response_received");
    expect(
      port.getRaw().featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)?.status
    ).toBe("succeeded");
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("keeps recovered review durable when the attempt-owned step update rejects", async () => {
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-review-update-reject"
    });
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn()
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-review-update-reject"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });

    const port = createMemoryPort(launchPort.getRaw());
    const runner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-review-update-reject",
          status: "completed",
          result: okResponse("codex_review", "review output")
        })
      )
    };
    const updateSpy = vi
      .spyOn(featureSprintOrchestrator, "updateFeatureSprintStep")
      .mockReturnValueOnce({ ok: false, error: "scripted step update rejection" });
    const orch = createFeatureSprintWorkerOrchestration({ state: port, runner });
    const result = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-review-update-reject"
    });
    updateSpy.mockRestore();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("review_stage_failed");
    expect(result.message).toContain("scripted step update rejection");
    expect(result.responseDurable).toBe(true);
    const attempt = getFeatureSprintExecutionAttempt(
      port.getRaw(),
      "attempt-review-update-reject"
    );
    expect(attempt?.status).toBe("response_received");
    expect(
      port.getRaw().featureSprintRunnerRuns.find((run) => run.id === attempt?.historyRunId)?.status
    ).toBe("succeeded");
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("protects an already accepted review verdict while recovering response/history", async () => {
    const seed = createDurableReviewReadyDogfoodState({
      repoPath: "C:/tmp/life-harness-review-accepted"
    });
    const launchPort = createMemoryPort(seed.state);
    const launchRunner = {
      run: vi.fn(async (request: FeatureSprintRunnerRequest) =>
        ambiguousFailure(request.profile)
      ),
      getAttemptStatus: vi.fn()
    };
    const launchOrch = createFeatureSprintWorkerOrchestration({
      state: launchPort,
      runner: launchRunner,
      createAttemptId: () => "attempt-review-accepted"
    });
    const next = getNextFeatureSprintLegalAction(seed.state, seed.planId);
    if (!("action" in next)) return;
    await launchOrch.launch({
      planId: seed.planId,
      expectedActionId: next.actionId,
      expectedStateRevision: next.stateRevision,
      expectedAction: "launch_review",
      runnerAgent: "codex"
    });
    const accepted = structuredClone(launchPort.getRaw());
    accepted.featureSprintPlans = accepted.featureSprintPlans.map((plan) =>
      plan.id === seed.planId
        ? {
            ...plan,
            steps: plan.steps.map((step) =>
              step.id === seed.stepId
                ? { ...step, reviewStatus: "accepted" as const, reviewVerdict: "accepted verdict" }
                : step
            )
          }
        : plan
    );
    const port = createMemoryPort(accepted);
    const runner = {
      run: vi.fn(),
      getAttemptStatus: vi.fn(
        async (): Promise<FeatureSprintAttemptStatusResponse> => ({
          ok: true,
          attemptId: "attempt-review-accepted",
          status: "completed",
          result: okResponse("codex_review", "new raw review")
        })
      )
    };
    const orch = createFeatureSprintWorkerOrchestration({ state: port, runner });
    const result = await orch.recover({
      planId: seed.planId,
      attemptId: "attempt-review-accepted"
    });
    expect(result.ok).toBe(true);
    const step = port
      .getRaw()
      .featureSprintPlans.find((plan) => plan.id === seed.planId)
      ?.steps.find((item) => item.id === seed.stepId);
    expect(step?.reviewStatus).toBe("accepted");
    expect(step?.reviewVerdict).toBe("accepted verdict");
    expect(runner.run).not.toHaveBeenCalled();
  });
});
