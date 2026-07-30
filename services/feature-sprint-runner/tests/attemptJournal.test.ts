import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FeatureSprintRunnerRequest, FeatureSprintRunnerResponse } from "../../../src/core/featureSprintRunner";
import {
  clearAttemptJournalInFlightForTests,
  getAttemptStatusFromJournal,
  readAttemptJournalRecord,
  runFeatureSprintPacketWithAttemptJournal,
  writeAttemptJournalRecord
} from "../src/attemptJournal";

const binding = {
  planId: "plan-1",
  actionId: "action-1",
  stateRevision: 2,
  profile: "codex_implementation" as const,
  cardId: "card-1",
  stepId: "step-1",
  taskId: "task-1",
  phase: "implement"
};

function baseRequest(attemptId: string): FeatureSprintRunnerRequest {
  return {
    profile: "codex_implementation",
    promptMarkdown: "Implement the tiny slice.",
    planId: "plan-1",
    stepId: "step-1",
    repoPath: path.join(os.tmpdir(), "unused-repo"),
    worktree: { enabled: true },
    attemptId,
    attemptBinding: binding
  };
}

function okResult(runId: string): FeatureSprintRunnerResponse {
  return {
    ok: true,
    profile: "codex_implementation",
    outputText: `result-for-${runId}`,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    runId,
    resultUsability: "usable"
  };
}

describe("attemptJournal", () => {
  let journalDir = "";

  beforeEach(async () => {
    clearAttemptJournalInFlightForTests();
    journalDir = await mkdtemp(path.join(os.tmpdir(), "fs-attempt-journal-"));
  });

  afterEach(async () => {
    clearAttemptJournalInFlightForTests();
    await rm(journalDir, { recursive: true, force: true });
  });

  it("spawns once for a review-profile attemptId and replays completed results", async () => {
    const reviewBinding = {
      planId: "plan-1",
      actionId: "plan-1::3::launch_review::task-1::review",
      stateRevision: 3,
      profile: "cursor_review" as const,
      cardId: "card-1",
      stepId: "step-1",
      taskId: "task-1",
      phase: "review",
      clarifiedSpecRevision: 1
    };
    const reviewRequest = (attemptId: string): FeatureSprintRunnerRequest => ({
      profile: "cursor_review",
      promptMarkdown: "Review the slice.",
      planId: "plan-1",
      stepId: "step-1",
      repoPath: path.join(os.tmpdir(), "unused-repo"),
      attemptId,
      attemptBinding: reviewBinding
    });
    const reviewOk = (runId: string): FeatureSprintRunnerResponse => ({
      ok: true,
      profile: "cursor_review",
      outputText: "```feature-review-verdict\n{\"status\":\"accepted\",\"verdict\":\"ok\"}\n```",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      runId,
      resultUsability: "usable"
    });

    const runOnce = vi.fn(async () => reviewOk("spawned-review-1"));
    const first = await runFeatureSprintPacketWithAttemptJournal(reviewRequest("attempt-review-1"), {
      journalDir,
      runOnce
    });
    expect("conflict" in first).toBe(false);
    if ("conflict" in first) {
      return;
    }
    expect(first.ok).toBe(true);
    expect(runOnce).toHaveBeenCalledTimes(1);

    const second = await runFeatureSprintPacketWithAttemptJournal(reviewRequest("attempt-review-1"), {
      journalDir,
      runOnce
    });
    expect("conflict" in second).toBe(false);
    if ("conflict" in second) {
      return;
    }
    expect(second.outputText).toBe(first.outputText);
    expect(runOnce).toHaveBeenCalledTimes(1);

    const mismatched = await runFeatureSprintPacketWithAttemptJournal(
      {
        ...reviewRequest("attempt-review-1"),
        attemptBinding: { ...reviewBinding, stateRevision: 99 }
      },
      { journalDir, runOnce }
    );
    expect("conflict" in mismatched).toBe(true);
    if ("conflict" in mismatched) {
      expect(mismatched.conflict.status).toBe("identity_conflict");
    }
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it("treats correction-cycle lineage as immutable attempt identity", async () => {
    const correctionRequest = baseRequest("attempt-correction-identity");
    correctionRequest.attemptBinding = {
      ...binding,
      purpose: "correction",
      correctionCycle: 1,
      priorReviewAttemptId: "attempt-review-1",
      reviewCycleHandoffId: "review-cycle-1"
    };
    const runOnce = vi.fn(async () => okResult("spawned-correction-1"));
    const first = await runFeatureSprintPacketWithAttemptJournal(correctionRequest, {
      journalDir,
      runOnce
    });
    expect("conflict" in first).toBe(false);

    const conflict = await runFeatureSprintPacketWithAttemptJournal(
      {
        ...correctionRequest,
        attemptBinding: {
          ...correctionRequest.attemptBinding!,
          correctionCycle: 2
        }
      },
      { journalDir, runOnce }
    );
    expect("conflict" in conflict).toBe(true);
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it("spawns once for an attemptId and replays completed results", async () => {
    const runOnce = vi.fn(async () => okResult("spawned-1"));
    const first = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-1"), {
      journalDir,
      runOnce
    });
    expect("conflict" in first).toBe(false);
    if ("conflict" in first) {
      return;
    }
    expect(first.ok).toBe(true);
    expect(runOnce).toHaveBeenCalledTimes(1);

    const second = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-1"), {
      journalDir,
      runOnce
    });
    expect("conflict" in second).toBe(false);
    if ("conflict" in second) {
      return;
    }
    expect(second.outputText).toBe(first.outputText);
    expect(runOnce).toHaveBeenCalledTimes(1);

    const status = await getAttemptStatusFromJournal("attempt-1", journalDir);
    expect(status.status).toBe("completed");
    expect(status.result?.outputText).toBe(first.outputText);
    expect(status.providerSpawned).toBe(true);
  });

  it("rejects mismatched identity without spawning or overwriting", async () => {
    const runOnce = vi.fn(async () => okResult("spawned-1"));
    await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-2"), {
      journalDir,
      runOnce
    });
    expect(runOnce).toHaveBeenCalledTimes(1);

    const conflict = await runFeatureSprintPacketWithAttemptJournal(
      {
        ...baseRequest("attempt-2"),
        attemptBinding: { ...binding, stateRevision: 99 }
      },
      { journalDir, runOnce }
    );
    expect("conflict" in conflict).toBe(true);
    if (!("conflict" in conflict)) {
      return;
    }
    expect(conflict.conflict.status).toBe("identity_conflict");
    expect(runOnce).toHaveBeenCalledTimes(1);

    const original = await readAttemptJournalRecord("attempt-2", journalDir);
    expect(original?.identity.stateRevision).toBe(2);
  });

  it("does not respawn an interrupted running record after process restart simulation", async () => {
    await writeAttemptJournalRecord(
      {
        attemptId: "attempt-3",
        runId: "run-interrupted",
        identity: binding,
        status: "running",
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        providerSpawned: true,
        requestSummary: {
          profile: "codex_implementation",
          planId: "plan-1",
          promptChars: 10
        }
      },
      journalDir
    );

    const runOnce = vi.fn(async () => okResult("should-not-run"));
    const result = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-3"), {
      journalDir,
      runOnce
    });
    expect(runOnce).not.toHaveBeenCalled();
    expect("conflict" in result).toBe(false);
    if ("conflict" in result) {
      return;
    }
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not respawned/i);

    const status = await getAttemptStatusFromJournal("attempt-3", journalDir);
    expect(status.status).toBe("interrupted");
    expect(status.providerSpawned).toBe(true);
  });

  it("reloads completed journal entries after clearing in-flight (restart)", async () => {
    const runOnce = vi.fn(async () => okResult("spawned-restart"));
    await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-4"), {
      journalDir,
      runOnce
    });
    clearAttemptJournalInFlightForTests();

    const status = await getAttemptStatusFromJournal("attempt-4", journalDir);
    expect(status.status).toBe("completed");
    expect(status.result?.outputText).toContain("spawned-restart");

    const replay = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-4"), {
      journalDir,
      runOnce
    });
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect("conflict" in replay).toBe(false);
    if ("conflict" in replay) {
      return;
    }
    expect(replay.outputText).toContain("spawned-restart");
  });

  it("joins concurrent cold claims so provider spawns once", async () => {
    let active = 0;
    let maxActive = 0;
    const runOnce = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
      return okResult("spawned-concurrent");
    });

    const [a, b] = await Promise.all([
      runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-concurrent"), {
        journalDir,
        runOnce
      }),
      runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-concurrent"), {
        journalDir,
        runOnce
      })
    ]);

    expect("conflict" in a).toBe(false);
    expect("conflict" in b).toBe(false);
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(maxActive).toBe(1);
  });

  it("rejects mismatched binding while first request is in flight", async () => {
    const runOnce = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return okResult("spawned-mismatch");
    });

    const firstPromise = runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-mismatch"), {
      journalDir,
      runOnce
    });

    // Ensure first request registered in-flight before second POST.
    await new Promise((resolve) => setTimeout(resolve, 5));

    const second = await runFeatureSprintPacketWithAttemptJournal(
      {
        ...baseRequest("attempt-mismatch"),
        attemptBinding: { ...binding, stateRevision: 99 }
      },
      { journalDir, runOnce }
    );

    expect("conflict" in second).toBe(true);
    if (!("conflict" in second)) {
      return;
    }
    expect(second.conflict.status).toBe("identity_conflict");
    expect(second.conflict.identityConflict).toBe(true);

    const first = await firstPromise;
    expect("conflict" in first).toBe(false);
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it("returns successful result when completed journal writes fail after retries", async () => {
    const runOnce = vi.fn(async () => okResult("spawned-degraded"));
    let completedWriteAttempts = 0;
    const { writeAttemptJournalRecord } = await import("../src/attemptJournal");

    const result = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-degraded"), {
      journalDir,
      runOnce,
      journalWriteRetries: 3,
      writeRecord: async (record, dir) => {
        if (record.status === "completed" || record.status === "failed") {
          completedWriteAttempts += 1;
          throw new Error("simulated completed journal write failure");
        }
        await writeAttemptJournalRecord(record, dir);
      }
    });

    expect("conflict" in result).toBe(false);
    if ("conflict" in result) {
      return;
    }
    expect(result.ok).toBe(true);
    expect(result.journalDurability).toBe("degraded_in_process_only");
    expect(result.outputText).toContain("spawned-degraded");
    expect(completedWriteAttempts).toBe(3);
    expect(runOnce).toHaveBeenCalledTimes(1);

    const status = await getAttemptStatusFromJournal("attempt-degraded", journalDir);
    expect(status.status).toBe("completed");
    expect(status.result?.outputText).toContain("spawned-degraded");
    expect(status.result?.journalDurability).toBe("degraded_in_process_only");

    const duplicate = await runFeatureSprintPacketWithAttemptJournal(
      baseRequest("attempt-degraded"),
      {
        journalDir,
        runOnce,
        writeRecord: async () => {
          throw new Error("should not write again");
        }
      }
    );
    expect("conflict" in duplicate).toBe(false);
    if ("conflict" in duplicate) {
      return;
    }
    expect(duplicate.outputText).toContain("spawned-degraded");
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it("writes a durable completed record when a transient journal failure recovers", async () => {
    const runOnce = vi.fn(async () => okResult("spawned-retry-ok"));
    let completedFailures = 0;
    const { writeAttemptJournalRecord } = await import("../src/attemptJournal");

    const result = await runFeatureSprintPacketWithAttemptJournal(baseRequest("attempt-retry-ok"), {
      journalDir,
      runOnce,
      journalWriteRetries: 3,
      writeRecord: async (record, dir) => {
        if (
          (record.status === "completed" || record.status === "failed") &&
          completedFailures < 1
        ) {
          completedFailures += 1;
          throw new Error("transient journal failure");
        }
        await writeAttemptJournalRecord(record, dir);
      }
    });

    expect("conflict" in result).toBe(false);
    if ("conflict" in result) {
      return;
    }
    expect(result.ok).toBe(true);
    expect(result.journalDurability).toBe("durable");
    expect(completedFailures).toBe(1);

    clearAttemptJournalInFlightForTests();
    const status = await getAttemptStatusFromJournal("attempt-retry-ok", journalDir);
    expect(status.status).toBe("completed");
    expect(status.result?.outputText).toContain("spawned-retry-ok");
  });
});
