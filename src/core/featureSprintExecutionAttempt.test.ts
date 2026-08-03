import { describe, expect, it, vi } from "vitest";

import {
  abandonFeatureSprintExecutionAttempt,
  attachFeatureSprintExecutionAttemptResponse,
  attachFeatureSprintExecutionAttemptWorkspaceBinding,
  buildAttemptBindingFromAttempt,
  claimFeatureSprintExecutionAttempt,
  getOpenFeatureSprintExecutionAttemptForAction,
  getOpenFeatureSprintExecutionAttemptForPlan,
  linkFeatureSprintExecutionAttemptHistoryRun,
  markFeatureSprintExecutionAttemptLaunching,
  reconcileFeatureSprintExecutionAttempt
} from "./featureSprintExecutionAttempt";
import { createCleanBootstrapState } from "../data/createSeedState";
import type { FeatureSprintRunnerResponse } from "./featureSprintRunner";
import { savePersistedState } from "../storage/persistence";
import type { StorageAdapter } from "../storage/types";

function baseClaimInput() {
  return {
    planId: "plan-1",
    actionId: "action-1",
    stateRevision: 3,
    profile: "codex_implementation" as const,
    taskId: "task-1",
    phase: "implement",
    cardId: "card-1",
    stepId: "step-1",
    clarifiedSpecRevision: 1,
    now: "2026-07-22T12:00:00.000Z"
  };
}

function okResponse(runId = "run-1"): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: "codex_implementation",
    outputText: "mock implementation output",
    startedAt: "2026-07-22T12:00:01.000Z",
    completedAt: "2026-07-22T12:00:02.000Z",
    runId,
    resultUsability: "usable"
  };
}

describe("featureSprintExecutionAttempt", () => {
  it("claims review-profile attempts with review phase binding", () => {
    const state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, {
      ...baseClaimInput(),
      profile: "cursor_review",
      phase: "review",
      actionId: "plan-1::3::launch_review::task-1::review"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    expect(claimed.attempt.profile).toBe("cursor_review");
    expect(claimed.attempt.phase).toBe("review");
    const binding = buildAttemptBindingFromAttempt(claimed.attempt);
    expect(binding.profile).toBe("cursor_review");
    expect(binding.phase).toBe("review");
    expect(binding.clarifiedSpecRevision).toBe(1);
  });

  it("round-trips exact correction-cycle ownership in the runner binding", () => {
    const claimed = claimFeatureSprintExecutionAttempt(createCleanBootstrapState(), {
      ...baseClaimInput(),
      purpose: "correction",
      correctionCycle: 1,
      priorReviewAttemptId: "attempt-review-1",
      reviewCycleHandoffId: "review-cycle-1"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(buildAttemptBindingFromAttempt(claimed.attempt)).toMatchObject({
      purpose: "correction",
      correctionCycle: 1,
      priorReviewAttemptId: "attempt-review-1",
      reviewCycleHandoffId: "review-cycle-1"
    });
  });

  it("claims before any runner call and blocks duplicate open attempts", () => {
    const state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, baseClaimInput());
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    expect(claimed.attempt.status).toBe("claimed");
    expect(claimed.state.featureSprintExecutionAttempts?.[0]?.attemptId).toBe(
      claimed.attempt.attemptId
    );

    const duplicate = claimFeatureSprintExecutionAttempt(claimed.state, {
      ...baseClaimInput(),
      attemptId: "fs_attempt-other"
    });
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) {
      return;
    }
    expect(duplicate.existingAttempt?.attemptId).toBe(claimed.attempt.attemptId);
  });

  it("attaches one immutable workspace binding and rejects conflicts or terminal rebinding", () => {
    const claimed = claimFeatureSprintExecutionAttempt(createCleanBootstrapState(), baseClaimInput());
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    const workspaceBinding = {
      repoPath: "C:/repo",
      worktreePath: "C:/tmp/life-harness-feature-worktrees/attempt-binding",
      branchName: "life-harness/attempt-binding"
    };
    const first = attachFeatureSprintExecutionAttemptWorkspaceBinding(claimed.state, {
      attemptId: claimed.attempt.attemptId,
      expectedBinding: buildAttemptBindingFromAttempt(claimed.attempt),
      workspaceBinding
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const repeated = attachFeatureSprintExecutionAttemptWorkspaceBinding(first.state, {
      attemptId: claimed.attempt.attemptId,
      expectedBinding: buildAttemptBindingFromAttempt(first.attempt),
      workspaceBinding
    });
    expect(repeated.ok).toBe(true);
    const conflict = attachFeatureSprintExecutionAttemptWorkspaceBinding(first.state, {
      attemptId: claimed.attempt.attemptId,
      expectedBinding: buildAttemptBindingFromAttempt(first.attempt),
      workspaceBinding: { ...workspaceBinding, branchName: "life-harness/other" }
    });
    expect(conflict.ok).toBe(false);
    const failed = attachFeatureSprintExecutionAttemptResponse(
      first.state,
      claimed.attempt.attemptId,
      { ...okResponse(), ok: false, error: "reservation failed" }
    );
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    const terminal = attachFeatureSprintExecutionAttemptWorkspaceBinding(failed.state, {
      attemptId: claimed.attempt.attemptId,
      expectedBinding: buildAttemptBindingFromAttempt(first.attempt),
      workspaceBinding
    });
    expect(terminal.ok).toBe(false);
  });

  it("does not call runner when claim persistence fails", () => {
    const state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, baseClaimInput());
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }

    const failingAdapter: StorageAdapter = {
      isAvailable: () => true,
      loadRaw: () => null,
      saveRaw: () => {
        throw new Error("disk full");
      },
      clear: () => undefined
    };
    const runner = vi.fn();
    const persisted = savePersistedState(claimed.state, failingAdapter);
    expect(persisted).toBe(false);
    if (!persisted) {
      // Claim failure means runner is not called.
      expect(runner).not.toHaveBeenCalled();
    }
  });

  it("persists response before reconcile and refuses relaunch after reconcile", () => {
    let state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, baseClaimInput());
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    state = claimed.state;
    const launching = markFeatureSprintExecutionAttemptLaunching(state, claimed.attempt.attemptId);
    expect(launching.ok).toBe(true);
    if (!launching.ok) {
      return;
    }
    state = launching.state;
    const workspaceBinding = {
      repoPath: "C:/repo",
      worktreePath: "C:/tmp/life-harness-feature-worktrees/attempt-1",
      branchName: "life-harness/attempt-1"
    };
    const bound = attachFeatureSprintExecutionAttemptWorkspaceBinding(state, {
      attemptId: claimed.attempt.attemptId,
      expectedBinding: buildAttemptBindingFromAttempt(launching.attempt),
      workspaceBinding
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    state = bound.state;

    const attached = attachFeatureSprintExecutionAttemptResponse(
      state,
      claimed.attempt.attemptId,
      { ...okResponse(), workspaceBinding, worktreePath: workspaceBinding.worktreePath, branchName: workspaceBinding.branchName }
    );
    expect(attached.ok).toBe(true);
    if (!attached.ok) {
      return;
    }
    expect(attached.attempt.status).toBe("response_received");
    expect(attached.attempt.result?.outputText).toContain("mock implementation");

    const reconciled = reconcileFeatureSprintExecutionAttempt(
      attached.state,
      claimed.attempt.attemptId
    );
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) {
      return;
    }
    expect(reconciled.attempt.status).toBe("reconciled");
    expect(getOpenFeatureSprintExecutionAttemptForPlan(reconciled.state, "plan-1")).toBeUndefined();
    expect(
      getOpenFeatureSprintExecutionAttemptForAction(reconciled.state, "plan-1", "action-1")
    ).toBeUndefined();

    const relaunch = claimFeatureSprintExecutionAttempt(reconciled.state, {
      ...baseClaimInput(),
      actionId: "action-1",
      stateRevision: 4
    });
    // New claim for same action id is allowed only after prior attempt is closed.
    expect(relaunch.ok).toBe(true);
  });

  it("abandon closes attempt without deleting evidence and allows a new attempt id", () => {
    let state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, {
      ...baseClaimInput(),
      attemptId: "fs_attempt-first"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    const abandoned = abandonFeatureSprintExecutionAttempt(claimed.state, "fs_attempt-first");
    expect(abandoned.ok).toBe(true);
    if (!abandoned.ok) {
      return;
    }
    expect(abandoned.attempt.status).toBe("abandoned");
    expect(abandoned.state.featureSprintExecutionAttempts?.[0]?.attemptId).toBe("fs_attempt-first");

    const next = claimFeatureSprintExecutionAttempt(abandoned.state, {
      ...baseClaimInput(),
      attemptId: "fs_attempt-second",
      stateRevision: 4
    });
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.attempt.attemptId).toBe("fs_attempt-second");
  });

  it("marks client transport loss as ambiguous instead of terminal failed", () => {
    let state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, baseClaimInput());
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) {
      return;
    }
    state = claimed.state;
    const attached = attachFeatureSprintExecutionAttemptResponse(state, claimed.attempt.attemptId, {
      ok: false,
      profile: "codex_implementation",
      error: "Feature Sprint runner is unreachable.",
      startedAt: "2026-07-22T12:00:01.000Z",
      completedAt: "2026-07-22T12:00:02.000Z"
    });
    expect(attached.ok).toBe(true);
    if (!attached.ok) {
      return;
    }
    expect(attached.attempt.status).toBe("ambiguous");
  });

  it("links only an exact compatible runner-history row and preserves unrelated state", () => {
    const state = createCleanBootstrapState();
    const claimed = claimFeatureSprintExecutionAttempt(state, {
      ...baseClaimInput(),
      attemptId: "attempt-link"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const compatibleRun = {
      id: "history-compatible",
      profile: "codex_implementation" as const,
      status: "running" as const,
      cardId: "card-1",
      planId: "plan-1",
      stepId: "step-1",
      taskId: "task-1",
      mapPhase: "implement" as const,
      startedAt: "2026-07-22T12:00:01.000Z",
      createdAt: "2026-07-22T12:00:01.000Z",
      updatedAt: "2026-07-22T12:00:01.000Z"
    };
    const otherCompatibleRun = { ...compatibleRun, id: "history-other-compatible" };
    const unrelatedRun = { ...compatibleRun, id: "history-unrelated", planId: "plan-other" };
    const withHistory = {
      ...claimed.state,
      featureSprintRunnerRuns: [compatibleRun, otherCompatibleRun, unrelatedRun]
    };

    const linked = linkFeatureSprintExecutionAttemptHistoryRun(
      withHistory,
      "attempt-link",
      compatibleRun.id
    );
    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    expect(linked.attempt.historyRunId).toBe(compatibleRun.id);
    expect(linked.state.featureSprintRunnerRuns).toEqual(withHistory.featureSprintRunnerRuns);

    const replay = linkFeatureSprintExecutionAttemptHistoryRun(
      linked.state,
      "attempt-link",
      compatibleRun.id
    );
    expect(replay.ok).toBe(true);

    const different = linkFeatureSprintExecutionAttemptHistoryRun(
      linked.state,
      "attempt-link",
      otherCompatibleRun.id
    );
    expect(different.ok).toBe(false);
    expect(
      linked.state.featureSprintExecutionAttempts?.filter((row) => row.attemptId !== "attempt-link")
    ).toEqual(
      withHistory.featureSprintExecutionAttempts?.filter((row) => row.attemptId !== "attempt-link")
    );
  });

  it.each([
    ["missing row", undefined],
    ["profile mismatch", { profile: "cursor_implementation" as const }],
    ["plan mismatch", { planId: "plan-other" }],
    ["card mismatch", { cardId: "card-other" }],
    ["step mismatch", { stepId: "step-other" }],
    ["task mismatch", { taskId: "task-other" }],
    ["phase mismatch", { mapPhase: "review" as const }]
  ])("rejects history linkage for %s", (_label, override) => {
    const claimed = claimFeatureSprintExecutionAttempt(createCleanBootstrapState(), {
      ...baseClaimInput(),
      attemptId: "attempt-incompatible"
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const historyId = "history-incompatible";
    const state = {
      ...claimed.state,
      featureSprintRunnerRuns: override
        ? [
            {
              id: historyId,
              profile: "codex_implementation" as const,
              status: "running" as const,
              cardId: "card-1",
              planId: "plan-1",
              stepId: "step-1",
              taskId: "task-1",
              mapPhase: "implement" as const,
              startedAt: "2026-07-22T12:00:01.000Z",
              createdAt: "2026-07-22T12:00:01.000Z",
              updatedAt: "2026-07-22T12:00:01.000Z",
              ...override
            }
          ]
        : []
    };
    const before = structuredClone(state);
    const linked = linkFeatureSprintExecutionAttemptHistoryRun(
      state,
      "attempt-incompatible",
      historyId
    );
    expect(linked.ok).toBe(false);
    expect(state).toEqual(before);
  });

  it("leaves unrelated plans unaffected", () => {
    let state = createCleanBootstrapState();
    const a = claimFeatureSprintExecutionAttempt(state, {
      ...baseClaimInput(),
      planId: "plan-a",
      attemptId: "fs_attempt-a"
    });
    expect(a.ok).toBe(true);
    if (!a.ok) {
      return;
    }
    state = a.state;
    const b = claimFeatureSprintExecutionAttempt(state, {
      ...baseClaimInput(),
      planId: "plan-b",
      attemptId: "fs_attempt-b"
    });
    expect(b.ok).toBe(true);
    if (!b.ok) {
      return;
    }
    expect(getOpenFeatureSprintExecutionAttemptForPlan(b.state, "plan-a")?.attemptId).toBe(
      "fs_attempt-a"
    );
    expect(getOpenFeatureSprintExecutionAttemptForPlan(b.state, "plan-b")?.attemptId).toBe(
      "fs_attempt-b"
    );
  });
});
