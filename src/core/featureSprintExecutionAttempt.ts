import type { LifeHarnessData } from "./lifeHarnessData";
import { createId, nowIso } from "./ids";
import type {
  FeatureSprintRunnerAttemptBinding,
  FeatureSprintRunnerProfile,
  FeatureSprintRunnerResponse,
  FeatureSprintWorkspaceBinding
} from "./featureSprintRunner";
import {
  featureSprintWorkspaceBindingsEqual,
  isImplementationProfile,
  isReviewProfile,
  normalizeFeatureSprintWorkspaceBinding
} from "./featureSprintRunner";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintExecutionAttemptStatus,
  HarnessFeatureSprintRunnerRun
} from "./types";

export const MAX_FEATURE_SPRINT_EXECUTION_ATTEMPTS = 40;

export const OPEN_FEATURE_SPRINT_ATTEMPT_STATUSES: readonly HarnessFeatureSprintExecutionAttemptStatus[] =
  [
    "claimed",
    "launching",
    "running",
    "response_received",
    "failed",
    "ambiguous"
  ] as const;

export type FeatureSprintAttemptBinding = FeatureSprintRunnerAttemptBinding;

export type ClaimFeatureSprintExecutionAttemptInput = FeatureSprintAttemptBinding & {
  now?: string;
  attemptId?: string;
};

export type ClaimFeatureSprintExecutionAttemptResult =
  | {
      ok: true;
      state: LifeHarnessData;
      attempt: HarnessFeatureSprintExecutionAttempt;
    }
  | { ok: false; error: string; existingAttempt?: HarnessFeatureSprintExecutionAttempt };

function isOpenStatus(status: HarnessFeatureSprintExecutionAttemptStatus): boolean {
  return (OPEN_FEATURE_SPRINT_ATTEMPT_STATUSES as readonly string[]).includes(status);
}

export function listFeatureSprintExecutionAttempts(
  data: LifeHarnessData
): HarnessFeatureSprintExecutionAttempt[] {
  return data.featureSprintExecutionAttempts ?? [];
}

export function getFeatureSprintExecutionAttempt(
  data: LifeHarnessData,
  attemptId: string
): HarnessFeatureSprintExecutionAttempt | undefined {
  return listFeatureSprintExecutionAttempts(data).find((row) => row.attemptId === attemptId);
}

export function getOpenFeatureSprintExecutionAttemptForPlan(
  data: LifeHarnessData,
  planId: string
): HarnessFeatureSprintExecutionAttempt | undefined {
  return listFeatureSprintExecutionAttempts(data).find(
    (row) => row.planId === planId && isOpenStatus(row.status)
  );
}

export function getOpenFeatureSprintExecutionAttemptForAction(
  data: LifeHarnessData,
  planId: string,
  actionId: string
): HarnessFeatureSprintExecutionAttempt | undefined {
  return listFeatureSprintExecutionAttempts(data).find(
    (row) => row.planId === planId && row.actionId === actionId && isOpenStatus(row.status)
  );
}

function replaceAttempt(
  data: LifeHarnessData,
  attempt: HarnessFeatureSprintExecutionAttempt
): LifeHarnessData {
  const existing = listFeatureSprintExecutionAttempts(data);
  const without = existing.filter((row) => row.attemptId !== attempt.attemptId);
  const next = [attempt, ...without].slice(0, MAX_FEATURE_SPRINT_EXECUTION_ATTEMPTS);
  return { ...data, featureSprintExecutionAttempts: next };
}

function bindingsMatch(
  left: FeatureSprintAttemptBinding,
  right: FeatureSprintAttemptBinding
): boolean {
  return (
    left.planId === right.planId &&
    left.actionId === right.actionId &&
    left.stateRevision === right.stateRevision &&
    left.profile === right.profile &&
    (left.cardId ?? "") === (right.cardId ?? "") &&
    (left.stepId ?? "") === (right.stepId ?? "") &&
    (left.taskId ?? "") === (right.taskId ?? "") &&
    (left.phase ?? "") === (right.phase ?? "") &&
    (left.clarifiedSpecRevision ?? null) === (right.clarifiedSpecRevision ?? null) &&
    (left.purpose ?? "") === (right.purpose ?? "") &&
    (left.correctionCycle ?? null) === (right.correctionCycle ?? null) &&
    (left.priorReviewAttemptId ?? "") === (right.priorReviewAttemptId ?? "") &&
    (left.correctionAttemptId ?? "") === (right.correctionAttemptId ?? "") &&
    (left.reviewCycleHandoffId ?? "") === (right.reviewCycleHandoffId ?? "") &&
    featureSprintWorkspaceBindingsEqual(left.workspaceBinding, right.workspaceBinding)
  );
}

export function claimFeatureSprintExecutionAttempt(
  data: LifeHarnessData,
  input: ClaimFeatureSprintExecutionAttemptInput
): ClaimFeatureSprintExecutionAttemptResult {
  const planId = input.planId.trim();
  const actionId = input.actionId.trim();
  if (!planId || !actionId) {
    return { ok: false, error: "planId and actionId are required to claim an attempt." };
  }
  if (!Number.isFinite(input.stateRevision) || input.stateRevision < 0) {
    return { ok: false, error: "stateRevision must be a non-negative number." };
  }

  const openForAction = getOpenFeatureSprintExecutionAttemptForAction(data, planId, actionId);
  if (openForAction) {
    return {
      ok: false,
      error: "An open execution attempt already exists for this legal action.",
      existingAttempt: openForAction
    };
  }

  const openForPlan = getOpenFeatureSprintExecutionAttemptForPlan(data, planId);
  if (openForPlan) {
    return {
      ok: false,
      error: "An open execution attempt already exists for this plan.",
      existingAttempt: openForPlan
    };
  }

  if (isReviewProfile(input.profile)) {
    if (!input.taskId?.trim() || !input.stepId?.trim()) {
      return {
        ok: false,
        error: "Durable review claims require taskId and stepId."
      };
    }
  }

  const timestamp = input.now ?? nowIso();
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    attemptId: input.attemptId?.trim() || createId("fs_attempt"),
    planId,
    actionId,
    stateRevision: Math.floor(input.stateRevision),
    profile: input.profile,
    status: "claimed",
    claimedAt: timestamp,
    updatedAt: timestamp,
    cardId: input.cardId?.trim() || undefined,
    stepId: input.stepId?.trim() || undefined,
    taskId: input.taskId?.trim() || undefined,
    phase: input.phase?.trim() || undefined,
    clarifiedSpecRevision:
      input.clarifiedSpecRevision !== undefined && Number.isFinite(input.clarifiedSpecRevision)
        ? Math.floor(input.clarifiedSpecRevision)
        : undefined,
    purpose: input.purpose,
    correctionCycle:
      input.correctionCycle !== undefined && Number.isFinite(input.correctionCycle)
        ? Math.floor(input.correctionCycle)
        : undefined,
    priorReviewAttemptId: input.priorReviewAttemptId?.trim() || undefined,
    correctionAttemptId: input.correctionAttemptId?.trim() || undefined,
    reviewCycleHandoffId: input.reviewCycleHandoffId?.trim() || undefined
  };

  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function markFeatureSprintExecutionAttemptLaunching(
  data: LifeHarnessData,
  attemptId: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status !== "claimed" && existing.status !== "launching") {
    return { ok: false, error: `Cannot mark launching from status ${existing.status}.` };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: "launching",
    launchedAt: existing.launchedAt ?? now,
    updatedAt: now
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function markFeatureSprintExecutionAttemptRunning(
  data: LifeHarnessData,
  attemptId: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (
    existing.status !== "claimed" &&
    existing.status !== "launching" &&
    existing.status !== "running"
  ) {
    return { ok: false, error: `Cannot mark running from status ${existing.status}.` };
  }
  if (isImplementationProfile(existing.profile) && !existing.workspaceBinding) {
    return { ok: false, error: "Implementation attempts require a durable workspace binding before running." };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: "running",
    launchedAt: existing.launchedAt ?? now,
    updatedAt: now
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

/**
 * Atomically attach the controller-reserved workspace after claim/launching.
 * The immutable claim binding remains unchanged; the workspace becomes part of it only here.
 */
export function attachFeatureSprintExecutionAttemptWorkspaceBinding(
  data: LifeHarnessData,
  input: {
    attemptId: string;
    expectedBinding: FeatureSprintAttemptBinding;
    workspaceBinding: FeatureSprintWorkspaceBinding;
    now?: string;
  }
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, input.attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status !== "claimed" && existing.status !== "launching") {
    return { ok: false, error: `Cannot bind workspace from status ${existing.status}.` };
  }
  const normalized = normalizeFeatureSprintWorkspaceBinding(input.workspaceBinding);
  if (!normalized) {
    return { ok: false, error: "Workspace binding is invalid." };
  }
  const currentBinding = buildAttemptBindingFromAttempt(existing);
  const expectedWithoutWorkspace = { ...input.expectedBinding, workspaceBinding: undefined };
  const currentWithoutWorkspace = { ...currentBinding, workspaceBinding: undefined };
  if (!bindingsMatch(currentWithoutWorkspace, expectedWithoutWorkspace)) {
    return { ok: false, error: "Workspace binding does not match the immutable attempt identity." };
  }
  if (existing.workspaceBinding) {
    if (featureSprintWorkspaceBindingsEqual(existing.workspaceBinding, normalized)) {
      return { ok: true, state: data, attempt: existing };
    }
    return { ok: false, error: "Execution attempt is already bound to a different workspace." };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    workspaceBinding: normalized,
    updatedAt: input.now ?? nowIso()
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

/**
 * Shared exact-link compatibility between a durable attempt and a runner-history row.
 * Sparse legacy rows remain compatible when their populated identity fields do not conflict.
 */
export function historyConflictsWithFeatureSprintExecutionAttempt(
  run: HarnessFeatureSprintRunnerRun,
  attempt: HarnessFeatureSprintExecutionAttempt
): boolean {
  if (run.profile !== attempt.profile) {
    return true;
  }
  if (attempt.planId && run.planId && run.planId !== attempt.planId) {
    return true;
  }
  if (attempt.stepId && run.stepId && run.stepId !== attempt.stepId) {
    return true;
  }
  if (attempt.cardId && run.cardId && run.cardId !== attempt.cardId) {
    return true;
  }
  if (attempt.taskId && run.taskId && run.taskId !== attempt.taskId) {
    return true;
  }
  if (attempt.phase && run.mapPhase && run.mapPhase !== attempt.phase) {
    return true;
  }
  if (
    attempt.workspaceBinding &&
    (!run.workspaceBinding ||
      !featureSprintWorkspaceBindingsEqual(run.workspaceBinding, attempt.workspaceBinding))
  ) {
    return true;
  }
  if (attempt.workspaceBinding) {
    if (run.repoPath && run.repoPath.replace(/\\/g, "/") !== attempt.workspaceBinding.repoPath) {
      return true;
    }
    if (run.worktreePath && run.worktreePath.replace(/\\/g, "/") !== attempt.workspaceBinding.worktreePath) {
      return true;
    }
    if (run.branchName && run.branchName !== attempt.workspaceBinding.branchName) {
      return true;
    }
  }
  return false;
}

export function isHistoryCompatibleWithFeatureSprintExecutionAttempt(
  run: HarnessFeatureSprintRunnerRun,
  attempt: HarnessFeatureSprintExecutionAttempt
): boolean {
  return !historyConflictsWithFeatureSprintExecutionAttempt(run, attempt);
}

/**
 * Link an exact runner-history row onto a durable attempt before runner POST.
 * Prefer calling this together with mark-running in one persisted mutation.
 */
export function linkFeatureSprintExecutionAttemptHistoryRun(
  data: LifeHarnessData,
  attemptId: string,
  historyRunId: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  const trimmed = historyRunId.trim();
  if (!trimmed) {
    return { ok: false, error: "historyRunId is required." };
  }
  const history = data.featureSprintRunnerRuns.find((run) => run.id === trimmed);
  if (!history) {
    return { ok: false, error: `Runner history row not found: ${trimmed}` };
  }
  if (!isHistoryCompatibleWithFeatureSprintExecutionAttempt(history, existing)) {
    return {
      ok: false,
      error: `Runner history ${trimmed} is incompatible with attempt ${attemptId}.`
    };
  }
  if (existing.historyRunId && existing.historyRunId !== trimmed) {
    return {
      ok: false,
      error: `Attempt ${attemptId} is already linked to history ${existing.historyRunId}.`
    };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    historyRunId: trimmed,
    updatedAt: now
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function attachFeatureSprintExecutionAttemptResponse(
  data: LifeHarnessData,
  attemptId: string,
  response: FeatureSprintRunnerResponse,
  options: { runnerRunId?: string; now?: string } = {}
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status === "reconciled" || existing.status === "abandoned") {
    return { ok: false, error: `Cannot attach response to ${existing.status} attempt.` };
  }

  if (isImplementationProfile(existing.profile) && !existing.workspaceBinding && response.ok) {
    return { ok: false, error: "Implementation attempts require a durable workspace binding before a successful response can attach." };
  }

  if (isImplementationProfile(existing.profile) && existing.workspaceBinding) {
    const responseBinding = response.workspaceBinding
      ? normalizeFeatureSprintWorkspaceBinding(response.workspaceBinding)
      : response.worktreePath && response.branchName
        ? normalizeFeatureSprintWorkspaceBinding({
            repoPath: existing.workspaceBinding.repoPath,
            worktreePath: response.worktreePath,
            branchName: response.branchName
          })
        : undefined;
    if ((response.workspaceBinding && !responseBinding) ||
      (responseBinding && !featureSprintWorkspaceBindingsEqual(responseBinding, existing.workspaceBinding)) ||
      (response.ok && !responseBinding)) {
      return { ok: false, error: "Runner response workspace identity is missing or conflicts with the durable attempt." };
    }
  }

  const now = options.now ?? nowIso();
  const ambiguousTransport = isAmbiguousTransportFailure(response);
  const ambiguousInterrupted =
    !response.ok &&
    typeof response.error === "string" &&
    /not respawned/i.test(response.error);
  const ambiguous = ambiguousTransport || ambiguousInterrupted;
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: response.ok ? "response_received" : ambiguous ? "ambiguous" : "failed",
    responseReceivedAt: response.ok ? now : existing.responseReceivedAt ?? (ambiguous ? undefined : now),
    updatedAt: now,
    runnerRunId: options.runnerRunId ?? response.runId ?? existing.runnerRunId,
    result: ambiguousTransport ? existing.result : response,
    failure: response.ok
      ? undefined
      : {
          message: response.error ?? response.diagnosticMessage ?? "Runner attempt failed.",
          failureClass: response.failureClass,
          terminationReason: response.terminationReason
        }
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

/**
 * Client-synthesized transport failures lack runner envelope fields.
 * Treat as ambiguous so the user must Check status instead of abandon+retry while a provider may still run.
 */
export function isAmbiguousTransportFailure(response: FeatureSprintRunnerResponse): boolean {
  if (response.ok) {
    return false;
  }
  if (response.runId || response.terminationReason || response.resultUsability || response.failureClass) {
    return false;
  }
  return true;
}

export function markFeatureSprintExecutionAttemptAmbiguous(
  data: LifeHarnessData,
  attemptId: string,
  reason: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status === "reconciled" || existing.status === "abandoned") {
    return { ok: false, error: `Cannot mark ${existing.status} attempt ambiguous.` };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: "ambiguous",
    updatedAt: now,
    failure: {
      message: reason,
      failureClass: existing.failure?.failureClass,
      terminationReason: existing.failure?.terminationReason
    }
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function abandonFeatureSprintExecutionAttempt(
  data: LifeHarnessData,
  attemptId: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status === "reconciled") {
    return { ok: false, error: "Reconciled attempts cannot be abandoned." };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: "abandoned",
    abandonedAt: now,
    updatedAt: now
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function reconcileFeatureSprintExecutionAttempt(
  data: LifeHarnessData,
  attemptId: string,
  now = nowIso()
): { ok: true; state: LifeHarnessData; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const existing = getFeatureSprintExecutionAttempt(data, attemptId);
  if (!existing) {
    return { ok: false, error: "Execution attempt not found." };
  }
  if (existing.status !== "response_received") {
    return {
      ok: false,
      error: "Only attempts with a persisted response can be reconciled."
    };
  }
  if (
    isImplementationProfile(existing.profile) &&
    (!existing.workspaceBinding ||
      !existing.result ||
      !featureSprintWorkspaceBindingsEqual(
        existing.result.workspaceBinding ??
          (existing.result.worktreePath && existing.result.branchName
            ? {
                repoPath: existing.workspaceBinding.repoPath,
                worktreePath: existing.result.worktreePath,
                branchName: existing.result.branchName
              }
            : undefined),
        existing.workspaceBinding
      ))
  ) {
    return { ok: false, error: "Implementation attempt cannot reconcile without an exact durable workspace response." };
  }
  const attempt: HarnessFeatureSprintExecutionAttempt = {
    ...existing,
    status: "reconciled",
    reconciledAt: now,
    updatedAt: now
  };
  return { ok: true, state: replaceAttempt(data, attempt), attempt };
}

export function buildAttemptBindingFromAttempt(
  attempt: HarnessFeatureSprintExecutionAttempt
): FeatureSprintAttemptBinding {
  return {
    planId: attempt.planId,
    actionId: attempt.actionId,
    stateRevision: attempt.stateRevision,
    profile: attempt.profile,
    cardId: attempt.cardId,
    stepId: attempt.stepId,
    taskId: attempt.taskId,
    phase: attempt.phase,
    clarifiedSpecRevision: attempt.clarifiedSpecRevision,
    purpose: attempt.purpose,
    correctionCycle: attempt.correctionCycle,
    priorReviewAttemptId: attempt.priorReviewAttemptId,
    correctionAttemptId: attempt.correctionAttemptId,
    reviewCycleHandoffId: attempt.reviewCycleHandoffId,
    workspaceBinding: attempt.workspaceBinding
  };
}
