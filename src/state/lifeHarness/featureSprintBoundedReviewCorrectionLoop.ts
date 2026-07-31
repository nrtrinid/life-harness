import { resolveFeatureSprintAutonomyPolicy } from "../../core/featureSprintAutonomyPolicy";
import {
  getFeatureSprintExecutionAttempt,
  getOpenFeatureSprintExecutionAttemptForPlan
} from "../../core/featureSprintExecutionAttempt";
import { findTaskInFeatureSprintMap } from "../../core/featureSprintMap";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import {
  parseFeatureReviewVerdictBlock,
  updateFeatureSprintStep
} from "../../core/featureSprintOrchestrator";
import {
  getCanonicalCorrectionAttempt,
  resolvePersistedImportedReviewOwner
} from "../../core/featureSprintReviewCycleHandoff";
import {
  isReviewProfile,
  type FeatureSprintRunnerAgent,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import {
  resolvePlanStateRevision,
  type HarnessFeatureSprintNextLegalAction
} from "../../core/featureSprintTaskContract";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintStep,
  HarnessFeatureSprintTask
} from "../../core/types";
import type {
  FeatureSprintCorrectionProofIngestion,
  FeatureSprintCorrectionProofIngestionResult
} from "./featureSprintCorrectionProofIngestion";
import type { FeatureSprintOrchestrationStatePort } from "./featureSprintOrchestrationStatePort";
import type {
  FeatureSprintReviewVerdictIngestionResult
} from "./featureSprintReviewVerdictIngestion";
import type {
  FeatureSprintWorkerLaunchResult,
  FeatureSprintWorkerOrchestration,
  FeatureSprintWorkerRecoverResult
} from "./featureSprintWorkerOrchestration";

export const FEATURE_SPRINT_NON_CONVERGENCE_REPEAT_THRESHOLD = 2;

export type FeatureSprintBoundedReviewCorrectionLoopCode =
  | "accepted"
  | "retry_limit_reached"
  | "non_converging"
  | "blocked"
  | "human_hold"
  | "not_applicable"
  | "cancelled"
  | "correction_attempt_ambiguous"
  | "rereview_attempt_ambiguous"
  | "recovery_required"
  | "ingestion_incomplete"
  | "persistence_conflict"
  | "state_unavailable"
  | "ownership_mismatch"
  | "handoff_incompatible"
  | "cycle_mismatch"
  | "unexpected_next_action"
  | "correction_launch_failed"
  | "correction_proof_failed"
  | "rereview_launch_failed"
  | "rereview_verdict_failed"
  | "transition_guard_reached"
  | "persist_failed";

export type FeatureSprintBoundedReviewCorrectionLoopInput = {
  planId: string;
  runnerAgent: FeatureSprintRunnerAgent;
  expectedTaskId?: string;
  expectedStepId?: string;
  expectedStateRevision?: number;
  signal?: AbortSignal;
};

export type FeatureSprintBoundedReviewCorrectionLoopResult = {
  ok: boolean;
  code: FeatureSprintBoundedReviewCorrectionLoopCode;
  terminal: boolean;
  message: string;
  planId: string;
  taskId?: string;
  stepId?: string;
  startingCycle: number;
  endingCycle: number;
  cyclesExecuted: number;
  totalPersistedCycles: number;
  correctionLimit?: number;
  importedReviewAttemptId?: string;
  correctionAttemptIds: string[];
  rereviewAttemptIds: string[];
  historyRunIds: string[];
  lastCorrectionOutput?: string;
  lastReviewOutput?: string;
  repeatedFindingFingerprint?: string;
  repeatedReviewAttemptIds?: string[];
  next?: HarnessFeatureSprintNextLegalAction;
  recoveryGuidance?: string;
  state?: LifeHarnessData;
};

export type FeatureSprintReviewVerdictIngestionPort = {
  ingest(input: {
    planId: string;
    attemptId: string;
    expectedActionId?: string;
    expectedStateRevision?: number;
  }): Promise<FeatureSprintReviewVerdictIngestionResult>;
};

export type CreateFeatureSprintBoundedReviewCorrectionLoopOptions = {
  state: FeatureSprintOrchestrationStatePort;
  workerOrchestration: FeatureSprintWorkerOrchestration;
  correctionProofIngestion: FeatureSprintCorrectionProofIngestion;
  reviewVerdictIngestion: FeatureSprintReviewVerdictIngestionPort;
  now?: () => Date;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
};

export type FeatureSprintBoundedReviewCorrectionLoop = {
  run(
    input: FeatureSprintBoundedReviewCorrectionLoopInput
  ): Promise<FeatureSprintBoundedReviewCorrectionLoopResult>;
};

type LoopContext = {
  data: LifeHarnessData;
  plan: HarnessFeatureSprintPlan;
  task: HarnessFeatureSprintTask;
  step: HarnessFeatureSprintStep;
  next: HarnessFeatureSprintNextLegalAction;
  cycle: number;
  limit: number;
  importedReviewAttemptId?: string;
};

type Tracker = {
  startingCycle?: number;
  cyclesExecuted: number;
  correctionAttemptIds: string[];
  rereviewAttemptIds: string[];
  historyRunIds: string[];
  lastCorrectionOutput?: string;
  lastReviewOutput?: string;
};

type NonConvergence = {
  fingerprint: string;
  reviewAttemptIds: string[];
};

function normalizeFindingPart(value: string): string[] {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .split(/\r?\n|[;•]+/g)
    .map((part) =>
      part
        .replace(/^[\s\-*#>\d.)\]]+/, "")
        .replace(/[`*_~]/g, "")
        .replace(/[^\p{L}\p{N}./\\:_-]+/gu, " ")
        .replace(/\s+/g, " ")
        .replace(/[.,!?]+$/g, "")
        .trim()
    )
    .filter(Boolean);
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function buildFeatureSprintReviewFindingFingerprint(
  text: string
): string | undefined {
  const parsed = parseFeatureReviewVerdictBlock(text);
  if (!parsed || parsed.status !== "needs_changes") {
    return undefined;
  }
  const parts = [
    ...normalizeFindingPart(parsed.verdict),
    ...normalizeFindingPart(parsed.nextPrompt ?? ""),
    ...(parsed.followUps ?? []).flatMap(normalizeFindingPart)
  ];
  const canonical = [...new Set(parts)].sort().join("\n");
  return canonical ? `feature-review-findings/v1:${fnv1a(canonical)}` : undefined;
}

function resolveContext(
  data: LifeHarnessData,
  planId: string,
  now: Date
): { ok: true; context: LoopContext } | { ok: false; message: string } {
  const plan = data.featureSprintPlans.find((item) => item.id === planId);
  if (!plan) {
    return { ok: false, message: `Feature Sprint plan not found: ${planId}` };
  }
  const next = getNextFeatureSprintLegalAction(data, planId, now);
  if (!("action" in next)) {
    return { ok: false, message: next.error };
  }
  const taskId = next.executionContext?.taskId ?? plan.executionTarget?.taskId;
  const task = taskId ? findTaskInFeatureSprintMap(plan.sprintMap, taskId)?.task : undefined;
  const stepId = task?.linkedStepId ?? plan.currentStepId;
  const step = stepId ? plan.steps.find((item) => item.id === stepId) : undefined;
  if (!task || !step || task.linkedStepId !== step.id) {
    return {
      ok: false,
      message: "Bounded review-correction loop requires one exact linked task and step."
    };
  }
  const canonical = getCanonicalCorrectionAttempt(task, step);
  if (!canonical.ok) {
    return { ok: false, message: canonical.error };
  }
  const limit =
    task.maxCorrectionAttempts ??
    step.maxCorrectionAttempts ??
    resolveFeatureSprintAutonomyPolicy(plan).maxCorrectionAttempts;
  return {
    ok: true,
    context: {
      data,
      plan,
      task,
      step,
      next,
      cycle: canonical.attempt,
      limit,
      importedReviewAttemptId: step.importedReviewAttemptId?.trim() || undefined
    }
  };
}

function stopMatches(context: LoopContext): boolean {
  const stop = context.step.reviewCorrectionLoopStop;
  return Boolean(
    stop &&
      stop.reason === "non_converging" &&
      stop.planId === context.plan.id &&
      stop.taskId === context.task.id &&
      stop.stepId === context.step.id &&
      stop.clarifiedSpecRevision === context.plan.clarifiedSpec?.revision &&
      stop.correctionCycle === context.cycle &&
      stop.importedReviewAttemptId === context.importedReviewAttemptId
  );
}

function findNonConvergence(context: LoopContext): NonConvergence | undefined {
  if (
    context.step.reviewStatus !== "needs_changes" ||
    !context.importedReviewAttemptId
  ) {
    return undefined;
  }
  const fingerprints: string[] = [];
  const reviewAttemptIds: string[] = [];
  let attemptId: string | undefined = context.importedReviewAttemptId;
  while (attemptId && fingerprints.length <= FEATURE_SPRINT_NON_CONVERGENCE_REPEAT_THRESHOLD) {
    const attempt = getFeatureSprintExecutionAttempt(context.data, attemptId);
    if (
      !attempt ||
      !isReviewProfile(attempt.profile) ||
      !attempt.result?.ok ||
      attempt.planId !== context.plan.id ||
      attempt.taskId !== context.task.id ||
      attempt.stepId !== context.step.id ||
      attempt.clarifiedSpecRevision !== context.plan.clarifiedSpec?.revision
    ) {
      break;
    }
    const fingerprint = buildFeatureSprintReviewFindingFingerprint(
      attempt.result.outputText ?? ""
    );
    if (!fingerprint) {
      break;
    }
    fingerprints.push(fingerprint);
    reviewAttemptIds.push(attempt.attemptId);
    attemptId =
      attempt.purpose === "rereview" ? attempt.priorReviewAttemptId : undefined;
  }
  if (
    fingerprints.length >= FEATURE_SPRINT_NON_CONVERGENCE_REPEAT_THRESHOLD + 1 &&
    fingerprints
      .slice(1, FEATURE_SPRINT_NON_CONVERGENCE_REPEAT_THRESHOLD + 1)
      .every((fingerprint) => fingerprint === fingerprints[0])
  ) {
    return {
      fingerprint: fingerprints[0]!,
      reviewAttemptIds: reviewAttemptIds.slice(
        0,
        FEATURE_SPRINT_NON_CONVERGENCE_REPEAT_THRESHOLD + 1
      )
    };
  }
  return undefined;
}

function isCorrectionContext(context: LoopContext): boolean {
  return (
    context.cycle > 0 ||
    context.step.reviewStatus === "needs_changes" ||
    Boolean(context.step.reviewCycleHandoff) ||
    Boolean(context.importedReviewAttemptId)
  );
}

function result(
  input: FeatureSprintBoundedReviewCorrectionLoopInput,
  tracker: Tracker,
  code: FeatureSprintBoundedReviewCorrectionLoopCode,
  options: {
    ok?: boolean;
    terminal?: boolean;
    message: string;
    context?: LoopContext;
    state?: LifeHarnessData;
    recoveryGuidance?: string;
    nonConvergence?: NonConvergence;
  }
): FeatureSprintBoundedReviewCorrectionLoopResult {
  const context = options.context;
  const cycle = context?.cycle ?? tracker.startingCycle ?? 0;
  return {
    ok: options.ok ?? false,
    code,
    terminal: options.terminal ?? false,
    message: options.message,
    planId: input.planId,
    taskId: context?.task.id ?? input.expectedTaskId,
    stepId: context?.step.id ?? input.expectedStepId,
    startingCycle: tracker.startingCycle ?? cycle,
    endingCycle: cycle,
    cyclesExecuted: tracker.cyclesExecuted,
    totalPersistedCycles: cycle,
    correctionLimit: context?.limit,
    importedReviewAttemptId: context?.importedReviewAttemptId,
    correctionAttemptIds: [...tracker.correctionAttemptIds],
    rereviewAttemptIds: [...tracker.rereviewAttemptIds],
    historyRunIds: [...new Set(tracker.historyRunIds)],
    lastCorrectionOutput: tracker.lastCorrectionOutput,
    lastReviewOutput: tracker.lastReviewOutput,
    repeatedFindingFingerprint: options.nonConvergence?.fingerprint,
    repeatedReviewAttemptIds: options.nonConvergence?.reviewAttemptIds,
    next: context?.next,
    recoveryGuidance: options.recoveryGuidance,
    state: options.state ?? context?.data
  };
}

function launchFailureCode(
  purpose: "correction" | "rereview",
  launch: FeatureSprintWorkerLaunchResult
): FeatureSprintBoundedReviewCorrectionLoopCode {
  if (launch.ok) return purpose === "correction" ? "correction_launch_failed" : "rereview_launch_failed";
  if (launch.code === "transport_ambiguous" || launch.code === "status_ambiguous") {
    return purpose === "correction"
      ? "correction_attempt_ambiguous"
      : "rereview_attempt_ambiguous";
  }
  if (
    launch.code === "mutex_held" ||
    launch.code === "open_attempt_exists" ||
    launch.code === "stale_action" ||
    launch.code === "claim_persist_failed"
  ) {
    return "persistence_conflict";
  }
  if (launch.code === "handoff_missing" || launch.code === "handoff_incompatible") {
    return "handoff_incompatible";
  }
  if (launch.code === "identity_conflict" || launch.code === "attempt_not_found") {
    return "ownership_mismatch";
  }
  if (
    launch.code === "persist_failed" ||
    launch.code.endsWith("_persist_failed")
  ) {
    return "persist_failed";
  }
  if (launch.recoveryRecommended) {
    return "recovery_required";
  }
  return purpose === "correction" ? "correction_launch_failed" : "rereview_launch_failed";
}

function recoverFailureCode(
  purpose: "correction" | "rereview",
  recovered: FeatureSprintWorkerRecoverResult
): FeatureSprintBoundedReviewCorrectionLoopCode {
  if (recovered.ok) return "recovery_required";
  if (recovered.code === "status_ambiguous" || recovered.code === "transport_ambiguous") {
    return purpose === "correction"
      ? "correction_attempt_ambiguous"
      : "rereview_attempt_ambiguous";
  }
  if (recovered.code === "identity_conflict") return "ownership_mismatch";
  if (recovered.code === "session_not_loaded") return "state_unavailable";
  if (
    recovered.code === "recovery_persist_failed" ||
    recovered.code === "history_repair_failed" ||
    recovered.code === "persist_failed"
  ) {
    return "persist_failed";
  }
  return "recovery_required";
}

function ingestionFailureCode(
  purpose: "correction" | "rereview",
  ingested:
    | FeatureSprintCorrectionProofIngestionResult
    | FeatureSprintReviewVerdictIngestionResult
): FeatureSprintBoundedReviewCorrectionLoopCode {
  if (ingested.ok) {
    return purpose === "correction" ? "correction_proof_failed" : "rereview_verdict_failed";
  }
  if (ingested.code === "persist_failed") return "persist_failed";
  if (
    ingested.code === "handoff_incompatible" ||
    ingested.code === "handoff_missing"
  ) {
    return "handoff_incompatible";
  }
  if (
    ingested.code === "ownership_mismatch" ||
    ingested.code === "history_incompatible" ||
    ingested.code === "conflicting_existing_verdict"
  ) {
    return "ownership_mismatch";
  }
  if (ingested.code === "cycle_mismatch") return "cycle_mismatch";
  if (
    ingested.code === "attempt_not_ready" ||
    ingested.code === "history_missing" ||
    ingested.code === "reconcile_failed" ||
    ingested.code === "history_import_failed"
  ) {
    return "ingestion_incomplete";
  }
  return purpose === "correction" ? "correction_proof_failed" : "rereview_verdict_failed";
}

function validateOpenAttempt(
  context: LoopContext,
  attempt: HarnessFeatureSprintExecutionAttempt
): { ok: true; purpose: "correction" | "rereview" } | { ok: false; message: string } {
  const purpose =
    attempt.purpose === "correction"
      ? "correction"
      : attempt.purpose === "rereview"
        ? "rereview"
        : undefined;
  const expectedCycle =
    purpose === "correction" && attempt.status === "claimed"
      ? context.cycle + 1
      : context.cycle;
  if (
    !purpose ||
    attempt.taskId !== context.task.id ||
    attempt.stepId !== context.step.id ||
    attempt.clarifiedSpecRevision !== context.plan.clarifiedSpec?.revision ||
    attempt.correctionCycle !== expectedCycle
  ) {
    return {
      ok: false,
      message: "Open attempt does not match the exact bounded correction-cycle context."
    };
  }
  if (
    purpose === "correction" &&
    (attempt.status === "claimed"
      ? attempt.priorReviewAttemptId !== context.importedReviewAttemptId
      : !context.step.reviewCycleHandoff ||
        attempt.priorReviewAttemptId !== context.step.reviewCycleHandoff.reviewAttemptId ||
        attempt.reviewCycleHandoffId !== context.step.reviewCycleHandoff.handoffId)
  ) {
    return { ok: false, message: "Open correction attempt handoff ownership is incompatible." };
  }
  if (
    purpose === "rereview" &&
    (!attempt.correctionAttemptId ||
      context.step.implementationProof?.sourceAttemptId !== attempt.correctionAttemptId)
  ) {
    return { ok: false, message: "Open rereview attempt correction ownership is incompatible." };
  }
  return { ok: true, purpose };
}

export function createFeatureSprintBoundedReviewCorrectionLoop(
  options: CreateFeatureSprintBoundedReviewCorrectionLoopOptions
): FeatureSprintBoundedReviewCorrectionLoop {
  const now = options.now ?? (() => new Date());

  async function run(
    input: FeatureSprintBoundedReviewCorrectionLoopInput
  ): Promise<FeatureSprintBoundedReviewCorrectionLoopResult> {
    const tracker: Tracker = {
      cyclesExecuted: 0,
      correctionAttemptIds: [],
      rereviewAttemptIds: [],
      historyRunIds: []
    };
    let transitionCount = 0;
    let guardLimit = 8;
    let firstRead = true;

    while (transitionCount < guardLimit) {
      if (input.signal?.aborted) {
        return result(input, tracker, "cancelled", {
          ok: true,
          terminal: true,
          message: "Bounded review-correction loop stopped before the next durable operation."
        });
      }
      const read = await options.state.read();
      if (!read.ok) {
        return result(input, tracker, "state_unavailable", {
          message: read.message,
          recoveryGuidance: "Load authoritative state, then invoke the bounded loop again."
        });
      }
      const rawPlan = read.state.featureSprintPlans.find(
        (item) => item.id === input.planId
      );
      const rawNext = rawPlan
        ? getNextFeatureSprintLegalAction(read.state, input.planId, now())
        : undefined;
      if (
        rawNext &&
        "action" in rawNext &&
        rawNext.action !== "launch_correction" &&
        rawNext.action !== "launch_review" &&
        rawNext.action !== "human_hold" &&
        rawNext.action !== "advance_task" &&
        !getOpenFeatureSprintExecutionAttemptForPlan(read.state, input.planId)
      ) {
        return result(input, tracker, "not_applicable", {
          ok: true,
          terminal: true,
          message: `Bounded controller does not execute authoritative action ${rawNext.action}.`,
          state: read.state
        });
      }
      const resolved = resolveContext(read.state, input.planId, now());
      if (!resolved.ok) {
        return result(input, tracker, "ownership_mismatch", {
          message: resolved.message,
          state: read.state
        });
      }
      const context = resolved.context;
      tracker.startingCycle ??= context.cycle;
      guardLimit = Math.max(
        8,
        (Math.max(0, context.limit - tracker.startingCycle) + 1) * 6 + 4
      );

      if (
        (input.expectedTaskId && input.expectedTaskId !== context.task.id) ||
        (input.expectedStepId && input.expectedStepId !== context.step.id)
      ) {
        return result(input, tracker, "ownership_mismatch", {
          message: "Expected task/step does not match authoritative bounded-loop ownership.",
          context
        });
      }
      if (
        firstRead &&
        input.expectedStateRevision !== undefined &&
        input.expectedStateRevision !== resolvePlanStateRevision(context.plan)
      ) {
        return result(input, tracker, "persistence_conflict", {
          message: "Expected state revision is stale.",
          context
        });
      }
      firstRead = false;

      if (stopMatches(context)) {
        const stop = context.step.reviewCorrectionLoopStop!;
        return result(input, tracker, "non_converging", {
          ok: true,
          terminal: true,
          message: "Equivalent needs_changes findings already stopped this bounded loop.",
          context,
          nonConvergence: {
            fingerprint: stop.repeatedFindingFingerprint,
            reviewAttemptIds: stop.reviewAttemptIds
          }
        });
      }

      const open = getOpenFeatureSprintExecutionAttemptForPlan(
        context.data,
        context.plan.id
      );
      if (open) {
        const exact = validateOpenAttempt(context, open);
        if (!exact.ok) {
          return result(input, tracker, "ownership_mismatch", {
            message: exact.message,
            context
          });
        }
        const purpose = exact.purpose;
        if (open.status === "claimed" || open.status === "launching") {
          transitionCount += 1;
          const launched = await options.workerOrchestration.launch({
            planId: input.planId,
            expectedActionId: open.actionId,
            expectedStateRevision: open.stateRevision,
            expectedAction:
              purpose === "correction" ? "launch_correction" : "launch_review",
            runnerAgent: input.runnerAgent,
            resumeAttemptId: open.attemptId
          });
          if (!launched.ok) {
            return result(input, tracker, launchFailureCode(purpose, launched), {
              message: launched.message,
              context,
              recoveryGuidance: launched.recoveryRecommended
                ? "Recover the exact resumed attempt; do not create another attempt."
                : undefined
            });
          }
          if (purpose === "correction") {
            tracker.cyclesExecuted += 1;
            tracker.correctionAttemptIds.push(launched.attemptId);
            tracker.lastCorrectionOutput = launched.outputText;
          } else {
            tracker.rereviewAttemptIds.push(launched.attemptId);
            tracker.lastReviewOutput = launched.outputText;
          }
          if (launched.historyRunId) tracker.historyRunIds.push(launched.historyRunId);
          continue;
        }
        if (open.status === "response_received") {
          transitionCount += 1;
          if (purpose === "correction") {
            const ingested = await options.correctionProofIngestion.ingest({
              planId: input.planId,
              attemptId: open.attemptId
            });
            if (!ingested.ok) {
              return result(input, tracker, ingestionFailureCode(purpose, ingested), {
                message: ingested.message,
                context,
                recoveryGuidance: ingested.recoveryGuidance
              });
            }
          } else {
            const ingested = await options.reviewVerdictIngestion.ingest({
              planId: input.planId,
              attemptId: open.attemptId
            });
            if (!ingested.ok) {
              return result(input, tracker, ingestionFailureCode(purpose, ingested), {
                message: ingested.message,
                context,
                recoveryGuidance: ingested.recoveryGuidance
              });
            }
          }
          continue;
        }

        transitionCount += 1;
        const recovered = await options.workerOrchestration.recover({
          planId: input.planId,
          attemptId: open.attemptId
        });
        if (!recovered.ok) {
          return result(input, tracker, recoverFailureCode(purpose, recovered), {
            message: recovered.message,
            context,
            recoveryGuidance: recovered.recoveryRecommended
              ? "Use exact Check status recovery; do not launch another worker."
              : undefined
          });
        }
        if (recovered.code === "waiting" || !recovered.response?.ok) {
          return result(input, tracker, "recovery_required", {
            message:
              recovered.message ??
              "The exact durable attempt is still waiting; no provider relaunch occurred.",
            context,
            recoveryGuidance: "Invoke the bounded loop again after the exact attempt changes state."
          });
        }
        if (purpose === "correction") {
          tracker.lastCorrectionOutput = recovered.outputText;
        } else {
          tracker.lastReviewOutput = recovered.outputText;
        }
        continue;
      }

      const nonConvergence = findNonConvergence(context);
      if (nonConvergence) {
        const detectedAt = now().toISOString();
        const persisted = await options.state.mutate((current) => {
          const currentContext = resolveContext(current, input.planId, now());
          if (!currentContext.ok) {
            return {
              ok: false,
              code: "ownership_mismatch",
              message: currentContext.message
            };
          }
          if (stopMatches(currentContext.context)) {
            return { ok: true, state: current, value: currentContext.context };
          }
          if (
            currentContext.context.importedReviewAttemptId !==
              context.importedReviewAttemptId ||
            currentContext.context.cycle !== context.cycle ||
            currentContext.context.step.reviewStatus !== "needs_changes"
          ) {
            return {
              ok: false,
              code: "persistence_conflict",
              message: "Review-cycle ownership changed before nonconvergence could be persisted."
            };
          }
          const updated = updateFeatureSprintStep(
            current,
            input.planId,
            context.step.id,
            {
              reviewCorrectionLoopStop: {
                reason: "non_converging",
                planId: context.plan.id,
                taskId: context.task.id,
                stepId: context.step.id,
                clarifiedSpecRevision: context.plan.clarifiedSpec!.revision,
                correctionCycle: context.cycle,
                importedReviewAttemptId: context.importedReviewAttemptId!,
                repeatedFindingFingerprint: nonConvergence.fingerprint,
                reviewAttemptIds: nonConvergence.reviewAttemptIds,
                detectedAt
              }
            },
            new Date(detectedAt)
          );
          if (!updated.ok) {
            return {
              ok: false,
              code: "persist_failed",
              message: updated.error ?? "Could not persist nonconvergence stop."
            };
          }
          const nextContext = resolveContext(updated.state, input.planId, new Date(detectedAt));
          if (!nextContext.ok) {
            return {
              ok: false,
              code: "persist_failed",
              message: nextContext.message
            };
          }
          return { ok: true, state: updated.state, value: nextContext.context };
        });
        if (!persisted.ok) {
          return result(
            input,
            tracker,
            persisted.code === "mutation_rejected" &&
              persisted.detailCode === "ownership_mismatch"
              ? "ownership_mismatch"
              : persisted.code === "stale_disk_snapshot"
                ? "persistence_conflict"
                : "persist_failed",
            {
              message: persisted.message,
              context
            }
          );
        }
        options.audit?.("bounded_loop_non_converging", {
          planId: input.planId,
          taskId: context.task.id,
          stepId: context.step.id,
          fingerprint: nonConvergence.fingerprint,
          reviewAttemptIds: nonConvergence.reviewAttemptIds
        });
        return result(input, tracker, "non_converging", {
          ok: true,
          terminal: true,
          message: "Equivalent needs_changes findings repeated across consecutive cycles.",
          context: persisted.value,
          state: persisted.state,
          nonConvergence
        });
      }

      if (
        context.cycle > 0 &&
        context.step.reviewStatus === "accepted" &&
        context.next.action === "advance_task"
      ) {
        return result(input, tracker, "accepted", {
          ok: true,
          terminal: true,
          message: "Targeted rereview accepted; the existing accepted next action is exposed.",
          context
        });
      }
      if (
        context.next.action === "human_hold" &&
        context.next.holdReason === "retry_limit_reached" &&
        isCorrectionContext(context)
      ) {
        return result(input, tracker, "retry_limit_reached", {
          ok: true,
          terminal: true,
          message: `Authoritative correction limit reached (${context.cycle}/${context.limit}).`,
          context
        });
      }
      if (
        context.step.reviewStatus === "blocked" &&
        context.next.action === "human_hold"
      ) {
        return result(input, tracker, "blocked", {
          ok: true,
          terminal: true,
          message: context.next.reason,
          context
        });
      }
      if (context.next.action === "human_hold" && isCorrectionContext(context)) {
        return result(input, tracker, "human_hold", {
          ok: true,
          terminal: true,
          message: context.next.reason,
          context
        });
      }

      if (context.next.action === "launch_correction") {
        if (
          !context.importedReviewAttemptId ||
          context.step.reviewStatus !== "needs_changes"
        ) {
          return result(input, tracker, "ownership_mismatch", {
            message: "Correction launch lacks an exact current imported review owner.",
            context
          });
        }
        const importedOwner = resolvePersistedImportedReviewOwner({
          data: context.data,
          planId: context.plan.id,
          taskId: context.task.id,
          stepId: context.step.id,
          clarifiedSpecRevision: context.plan.clarifiedSpec?.revision ?? 0,
          importedReviewAttemptId: context.importedReviewAttemptId
        });
        if (!importedOwner.ok) {
          return result(input, tracker, "handoff_incompatible", {
            message: importedOwner.error,
            context
          });
        }
        if (context.cycle >= context.limit) {
          return result(input, tracker, "retry_limit_reached", {
            ok: true,
            terminal: true,
            message: `Authoritative correction limit reached (${context.cycle}/${context.limit}).`,
            context
          });
        }
        transitionCount += 1;
        const launched = await options.workerOrchestration.launch({
          planId: input.planId,
          expectedActionId: context.next.actionId,
          expectedStateRevision: context.next.stateRevision,
          expectedAction: "launch_correction",
          runnerAgent: input.runnerAgent
        });
        if (!launched.ok) {
          return result(input, tracker, launchFailureCode("correction", launched), {
            message: launched.message,
            context,
            recoveryGuidance: launched.recoveryRecommended
              ? "Recover the exact correction attempt; do not relaunch."
              : undefined
          });
        }
        tracker.cyclesExecuted += 1;
        tracker.correctionAttemptIds.push(launched.attemptId);
        if (launched.historyRunId) tracker.historyRunIds.push(launched.historyRunId);
        tracker.lastCorrectionOutput = launched.outputText;
        transitionCount += 1;
        const ingested = await options.correctionProofIngestion.ingest({
          planId: input.planId,
          attemptId: launched.attemptId
        });
        if (!ingested.ok) {
          return result(input, tracker, ingestionFailureCode("correction", ingested), {
            message: ingested.message,
            context,
            recoveryGuidance: ingested.recoveryGuidance
          });
        }
        options.audit?.("bounded_loop_correction_ingested", {
          planId: input.planId,
          attemptId: launched.attemptId,
          correctionCycle: ingested.correctionCycle
        });
        continue;
      }

      if (context.next.action === "launch_review") {
        const correctionAttemptId = context.step.implementationProof?.sourceAttemptId;
        const correctionAttempt = correctionAttemptId
          ? getFeatureSprintExecutionAttempt(context.data, correctionAttemptId)
          : undefined;
        if (
          context.cycle <= 0 ||
          !correctionAttempt ||
          correctionAttempt.purpose !== "correction" ||
          correctionAttempt.correctionCycle !== context.cycle ||
          !context.step.reviewCycleHandoff
        ) {
          return result(input, tracker, "unexpected_next_action", {
            message: "launch_review is not an exact targeted rereview for this correction cycle.",
            context
          });
        }
        transitionCount += 1;
        const launched = await options.workerOrchestration.launch({
          planId: input.planId,
          expectedActionId: context.next.actionId,
          expectedStateRevision: context.next.stateRevision,
          expectedAction: "launch_review",
          runnerAgent: input.runnerAgent
        });
        if (!launched.ok) {
          return result(input, tracker, launchFailureCode("rereview", launched), {
            message: launched.message,
            context,
            recoveryGuidance: launched.recoveryRecommended
              ? "Recover the exact rereview attempt; do not relaunch."
              : undefined
          });
        }
        tracker.rereviewAttemptIds.push(launched.attemptId);
        if (launched.historyRunId) tracker.historyRunIds.push(launched.historyRunId);
        tracker.lastReviewOutput = launched.outputText;
        transitionCount += 1;
        const ingested = await options.reviewVerdictIngestion.ingest({
          planId: input.planId,
          attemptId: launched.attemptId
        });
        if (!ingested.ok) {
          return result(input, tracker, ingestionFailureCode("rereview", ingested), {
            message: ingested.message,
            context,
            recoveryGuidance: ingested.recoveryGuidance
          });
        }
        options.audit?.("bounded_loop_rereview_ingested", {
          planId: input.planId,
          attemptId: launched.attemptId,
          classification: ingested.classification
        });
        continue;
      }

      return result(input, tracker, "not_applicable", {
        ok: true,
        terminal: true,
        message: `Bounded controller does not execute authoritative action ${context.next.action}.`,
        context
      });
    }

    const finalRead = await options.state.read();
    const finalContext = finalRead.ok
      ? resolveContext(finalRead.state, input.planId, now())
      : undefined;
    return result(input, tracker, "transition_guard_reached", {
      message: "Defensive transition guard stopped the bounded loop.",
      context: finalContext?.ok ? finalContext.context : undefined,
      state: finalRead.ok ? finalRead.state : undefined,
      recoveryGuidance: "Inspect authoritative state before invoking the loop again."
    });
  }

  return { run };
}
