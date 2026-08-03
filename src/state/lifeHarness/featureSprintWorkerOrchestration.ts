import {
  attachFeatureSprintExecutionAttemptResponse,
  attachFeatureSprintExecutionAttemptWorkspaceBinding,
  buildAttemptBindingFromAttempt,
  claimFeatureSprintExecutionAttempt,
  getFeatureSprintExecutionAttempt,
  getOpenFeatureSprintExecutionAttemptForPlan,
  isAmbiguousTransportFailure,
  linkFeatureSprintExecutionAttemptHistoryRun,
  markFeatureSprintExecutionAttemptAmbiguous,
  markFeatureSprintExecutionAttemptLaunching,
  markFeatureSprintExecutionAttemptRunning
} from "../../core/featureSprintExecutionAttempt";
import {
  beginDurableLaunchGuard,
  createDurableLaunchMutex,
  type DurableLaunchMutex
} from "../../core/featureSprintDurableLaunchGuard";
import { applyFeatureSprintLegalAction } from "../../core/featureSprintApplyLegalAction";
import {
  buildApplyInputFromPresentation,
  validateFeatureSprintLegalActionTrigger
} from "../../core/featureSprintManualKernelBridge";
import {
  buildFeatureStepImplementationPacket,
  buildFeatureStepReviewPacket,
  updateFeatureSprintStep
} from "../../core/featureSprintOrchestrator";
import {
  buildFeatureSprintRunnerExecutionContext,
  findTaskInFeatureSprintMap,
  historyAttributionFromExecutionContext
} from "../../core/featureSprintMap";
import {
  applyRecoveredFeatureSprintRunnerStatus,
  classifyPersistedRecoveredRunnerSuccessReplay,
  hasPersistedRecoveredRunnerSuccess,
  hasSucceededRunnerHistory,
  shouldPreserveRecoveredRunnerSuccess,
  shouldPreserveSucceededRunnerHistory
} from "../../core/featureSprintRecoveredRunnerStatus";
import {
  canStageReviewOutputOnStep,
  findPlanStepForDurableReviewAttempt
} from "../../core/featureSprintReviewAttemptRecovery";
import {
  buildFeatureStepCorrectionHandoffPacket,
  buildFeatureStepRereviewHandoffPacket,
  buildReviewCycleHandoffId,
  buildReviewCycleHandoffSnapshot,
  getCanonicalCorrectionAttempt
} from "../../core/featureSprintReviewCycleHandoff";
import {
  completeFeatureSprintRunnerRun,
  createFeatureSprintRunnerRun
} from "../../core/featureSprintRunnerHistory";
import {
  buildRunnerProfile,
  composeImplementationRunnerOutputSummary,
  featureSprintWorkspaceBindingsEqual,
  isImplementationProfile,
  isReviewProfile,
  type FeatureSprintAttemptStatusResponse,
  type FeatureSprintRunnerAgent,
  type FeatureSprintRunnerRequest,
  type FeatureSprintRunnerResponse,
  type FeatureSprintWorkspaceReservationRequest
} from "../../core/featureSprintRunner";
import { getProjectForCard } from "../../core/projectRegistry";
import type { HarnessFeatureSprintNextLegalAction } from "../../core/featureSprintTaskContract";
import { createId, nowIso } from "../../core/ids";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan
} from "../../core/types";
import type {
  FeatureSprintOrchestrationStatePort,
  FeatureSprintOrchestrationStatePortCode,
  FeatureSprintStateMutation,
  FeatureSprintStatePortFailure
} from "./featureSprintOrchestrationStatePort";

// Re-export guard types for callers that share the mutex.
export { createDurableLaunchMutex, beginDurableLaunchGuard };
export type { DurableLaunchMutex };

export type FeatureSprintWorkerRunnerPort = {
  reserveWorkspace(
    request: FeatureSprintWorkspaceReservationRequest
  ): Promise<import("../../core/featureSprintRunner").FeatureSprintWorkspaceReservationResponse>;
  run(request: FeatureSprintRunnerRequest): Promise<FeatureSprintRunnerResponse>;
  getAttemptStatus(attemptId: string): Promise<FeatureSprintAttemptStatusResponse>;
};

export type FeatureSprintWorkerOrchestrationFailureCode =
  | "stale_action"
  | "unsupported_action"
  | "mutex_held"
  | "open_attempt_exists"
  | "claim_rejected"
  | "claim_persist_failed"
  | "kernel_apply_failed"
  | "launching_persist_failed"
  | "workspace_reservation_failed"
  | "workspace_binding_failed"
  | "packet_build_failed"
  | "handoff_missing"
  | "handoff_incompatible"
  | "correction_proof_missing"
  | "rereview_packet_build_failed"
  | "history_create_failed"
  | "running_persist_failed"
  | "runner_rejected"
  | "transport_ambiguous"
  | "identity_conflict"
  | "response_attach_failed"
  | "history_complete_failed"
  | "review_stage_failed"
  | "recovery_persist_failed"
  | "history_repair_failed"
  | "session_not_loaded"
  | "persist_failed"
  | "attempt_not_found"
  | "status_waiting"
  | "status_ambiguous";

export type FeatureSprintWorkerOrchestrationPartial = {
  attemptId?: string;
  attemptStatus?: HarnessFeatureSprintExecutionAttempt["status"];
  historyRunId?: string;
  runnerTransportMayHaveOccurred: boolean;
  recoveryRecommended: boolean;
  statePortCode?: FeatureSprintOrchestrationStatePortCode;
  response?: FeatureSprintRunnerResponse;
  responseDurable?: boolean;
};

export type FeatureSprintWorkerOrchestrationFailure = {
  ok: false;
  code: FeatureSprintWorkerOrchestrationFailureCode;
  message: string;
} & FeatureSprintWorkerOrchestrationPartial;

export type FeatureSprintWorkerLaunchSuccess = {
  ok: true;
  code: "response_received";
  attemptId: string;
  historyRunId?: string;
  attemptStatus: HarnessFeatureSprintExecutionAttempt["status"];
  response: FeatureSprintRunnerResponse;
  /** Implementation summary or review output for UI textareas. */
  outputText?: string;
  /** When review staging wrote reviewVerdict onto the bound step. */
  reviewStagedOnStepId?: string;
  preservedRecoveredSuccess?: boolean;
  state: LifeHarnessData;
};

export type FeatureSprintWorkerLaunchResult =
  | FeatureSprintWorkerLaunchSuccess
  | FeatureSprintWorkerOrchestrationFailure;

export type FeatureSprintWorkerRecoverSuccess = {
  ok: true;
  code: "recovered" | "waiting" | "preserved_success";
  attemptId: string;
  attemptStatus: HarnessFeatureSprintExecutionAttempt["status"];
  response?: FeatureSprintRunnerResponse;
  outputText?: string;
  reviewStagedOnStepId?: string;
  historyRunId?: string;
  historyRepaired?: boolean;
  transportLossRepaired?: boolean;
  historyRepairSkipped?: string;
  state: LifeHarnessData;
  message?: string;
};

export type FeatureSprintWorkerRecoverResult =
  | FeatureSprintWorkerRecoverSuccess
  | FeatureSprintWorkerOrchestrationFailure;

export type FeatureSprintWorkerLaunchInput = {
  planId: string;
  expectedActionId: string;
  expectedStateRevision: number;
  expectedAction: "launch_implementation" | "launch_review" | "launch_correction";
  runnerAgent: FeatureSprintRunnerAgent;
  /** Exact pre-transport claimed/launching attempt to continue after restart. */
  resumeAttemptId?: string;
};

export type FeatureSprintWorkerRecoverInput = {
  planId: string;
  attemptId: string;
};

export type CreateFeatureSprintWorkerOrchestrationOptions = {
  state: FeatureSprintOrchestrationStatePort;
  runner: FeatureSprintWorkerRunnerPort;
  mutex?: DurableLaunchMutex;
  now?: () => Date;
  createAttemptId?: () => string;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
};

export type FeatureSprintWorkerOrchestration = {
  launch(input: FeatureSprintWorkerLaunchInput): Promise<FeatureSprintWorkerLaunchResult>;
  recover(input: FeatureSprintWorkerRecoverInput): Promise<FeatureSprintWorkerRecoverResult>;
};

function fail(
  code: FeatureSprintWorkerOrchestrationFailureCode,
  message: string,
  partial: Partial<FeatureSprintWorkerOrchestrationPartial> = {}
): FeatureSprintWorkerOrchestrationFailure {
  return {
    ok: false,
    code,
    message,
    attemptId: partial.attemptId,
    attemptStatus: partial.attemptStatus,
    historyRunId: partial.historyRunId,
    runnerTransportMayHaveOccurred: partial.runnerTransportMayHaveOccurred ?? false,
    recoveryRecommended: partial.recoveryRecommended ?? false,
    statePortCode: partial.statePortCode,
    response: partial.response,
    responseDurable: partial.responseDurable
  };
}

function attemptSnapshot(
  state: LifeHarnessData,
  attemptId: string | undefined
): Pick<FeatureSprintWorkerOrchestrationPartial, "attemptId" | "attemptStatus" | "historyRunId"> {
  if (!attemptId) {
    return {};
  }
  const attempt = getFeatureSprintExecutionAttempt(state, attemptId);
  return {
    attemptId,
    attemptStatus: attempt?.status,
    historyRunId: attempt?.historyRunId
  };
}

function normalizeStatePortCode(
  code: FeatureSprintStatePortFailure["code"]
): FeatureSprintOrchestrationStatePortCode {
  if (code === "stale_disk_snapshot") {
    return "stale_snapshot";
  }
  if (code === "mutation_threw") {
    return "mutation_threw";
  }
  if (code === "session_not_loaded" || code === "read_failed") {
    return "state_unavailable";
  }
  return "persist_failed";
}

function failForStatePort(
  stageCode: FeatureSprintWorkerOrchestrationFailureCode,
  portFailure: FeatureSprintStatePortFailure,
  partial: Partial<FeatureSprintWorkerOrchestrationPartial> = {}
): FeatureSprintWorkerOrchestrationFailure {
  return fail(stageCode, portFailure.message, {
    ...partial,
    statePortCode: normalizeStatePortCode(portFailure.code)
  });
}

function isStatePortFailure(
  failure: FeatureSprintStatePortFailure
): boolean {
  return failure.code !== "mutation_rejected";
}

function stageReviewOutput(
  current: LifeHarnessData,
  attemptId: string,
  outputText: string
): FeatureSprintStateMutation<{ reviewStagedOnStepId?: string }> {
  const attempt = getFeatureSprintExecutionAttempt(current, attemptId);
  if (!attempt) {
    return {
      ok: false as const,
      code: "review_stage_failed",
      message: `Execution attempt not found while staging review output: ${attemptId}`
    };
  }
  const located = findPlanStepForDurableReviewAttempt(current, attempt);
  if (!located.ok) {
    return { ok: false as const, code: "review_stage_failed", message: located.error };
  }
  if (!canStageReviewOutputOnStep(located.step)) {
    return {
      ok: true as const,
      state: current,
      value: { reviewStagedOnStepId: undefined }
    };
  }
  const staged = updateFeatureSprintStep(current, attempt.planId, located.step.id, {
    reviewVerdict: outputText
  });
  if (!staged.ok) {
    return { ok: false as const, code: "review_stage_failed", message: staged.error };
  }
  return {
    ok: true as const,
    state: staged.state,
    value: { reviewStagedOnStepId: located.step.id }
  };
}

function inspectReviewOutputStage(
  current: LifeHarnessData,
  attemptId: string,
  outputText: string
): "needs_staging" | "already_staged" | "protected" {
  const attempt = getFeatureSprintExecutionAttempt(current, attemptId);
  if (!attempt || !isReviewProfile(attempt.profile)) {
    return "needs_staging";
  }
  const located = findPlanStepForDurableReviewAttempt(current, attempt);
  if (!located.ok) {
    return "needs_staging";
  }
  if (located.step.reviewVerdict === outputText) {
    return "already_staged";
  }
  return canStageReviewOutputOnStep(located.step) ? "needs_staging" : "protected";
}

export function createFeatureSprintWorkerOrchestration(
  options: CreateFeatureSprintWorkerOrchestrationOptions
): FeatureSprintWorkerOrchestration {
  const mutex = options.mutex ?? createDurableLaunchMutex();
  const resolveNow = options.now ?? (() => new Date());
  const createAttemptId = options.createAttemptId ?? (() => createId("fs_attempt"));
  const audit = options.audit;

  async function launch(
    input: FeatureSprintWorkerLaunchInput
  ): Promise<FeatureSprintWorkerLaunchResult> {
    if (
      input.expectedAction !== "launch_implementation" &&
      input.expectedAction !== "launch_review" &&
      input.expectedAction !== "launch_correction"
    ) {
      return fail("unsupported_action", `Unsupported orchestration action: ${input.expectedAction}`);
    }

    const isReview = input.expectedAction === "launch_review";
    const isCorrection = input.expectedAction === "launch_correction";
    const requiresWorkspace = !isReview;
    let attemptId: string | undefined;
    let historyRunId: string | undefined;
    let lastState: LifeHarnessData | undefined;
    let transportMayHaveOccurred = false;

    const guard = beginDurableLaunchGuard({
      mutex,
      hasOpenAttempt: () => {
        // Best-effort pre-check; authoritative open-attempt check happens inside claim mutate.
        return undefined;
      }
    });
    if (!guard.ok) {
      return fail(
        guard.reason === "mutex_held" ? "mutex_held" : "open_attempt_exists",
        guard.reason === "mutex_held"
          ? "Durable launch mutex is already held."
          : `Open execution attempt ${guard.openAttemptId} blocks a new launch.`,
        { attemptId: guard.openAttemptId, recoveryRecommended: Boolean(guard.openAttemptId) }
      );
    }

    try {
      // 1–2. Validate + claim (persisted)
      const claimMut = await options.state.mutate<{
        attempt: HarnessFeatureSprintExecutionAttempt;
        next?: HarnessFeatureSprintNextLegalAction;
        plan: HarnessFeatureSprintPlan;
        resumeLaunching: boolean;
      }>((current) => {
        const resumeAttempt = input.resumeAttemptId
          ? getFeatureSprintExecutionAttempt(current, input.resumeAttemptId)
          : undefined;
        if (input.resumeAttemptId && (!resumeAttempt || resumeAttempt.planId !== input.planId)) {
          return {
            ok: false,
            code: "attempt_not_found",
            message: "Exact pre-transport attempt was not found for resume."
          };
        }
        if (resumeAttempt?.status === "launching") {
          const plan = current.featureSprintPlans.find((item) => item.id === input.planId);
          const profile = buildRunnerProfile(
            input.runnerAgent,
            isReview ? "review" : "implementation"
          );
          const resumedTask = plan && resumeAttempt.taskId
            ? findTaskInFeatureSprintMap(plan.sprintMap, resumeAttempt.taskId)?.task
            : undefined;
          const resumedStep = plan?.steps.find(
            (item) => item.id === resumeAttempt.stepId
          );
          const purposeMatches =
            input.expectedAction === "launch_correction"
              ? resumeAttempt.purpose === "correction"
              : input.expectedAction === "launch_review"
                ? resumeAttempt.purpose === "initial_review" ||
                  resumeAttempt.purpose === "rereview"
                : resumeAttempt.purpose === "implementation";
          const commonBindingMatches =
            Boolean(plan) &&
            resumeAttempt.cardId === plan?.cardId &&
            resumeAttempt.clarifiedSpecRevision === plan?.clarifiedSpec?.revision &&
            Boolean(resumedTask) &&
            resumedTask?.linkedStepId === resumedStep?.id;
          const correctionBindingMatches =
            resumeAttempt.purpose !== "correction" ||
            (resumedStep?.reviewCycleHandoff?.reviewAttemptId ===
              resumeAttempt.priorReviewAttemptId &&
              resumedStep?.reviewCycleHandoff?.correctionCycle ===
                resumeAttempt.correctionCycle &&
              resumedStep?.reviewCycleHandoff?.handoffId ===
                resumeAttempt.reviewCycleHandoffId);
          const rereviewBindingMatches =
            resumeAttempt.purpose !== "rereview" ||
            (resumedStep?.implementationProof?.sourceAttemptId ===
              resumeAttempt.correctionAttemptId &&
              resumedStep?.reviewCycleHandoff?.reviewAttemptId ===
                resumeAttempt.priorReviewAttemptId &&
              resumedStep?.reviewCycleHandoff?.correctionCycle ===
                resumeAttempt.correctionCycle &&
              resumedStep?.reviewCycleHandoff?.handoffId ===
                resumeAttempt.reviewCycleHandoffId);
          if (
            !plan ||
            resumeAttempt.actionId !== input.expectedActionId ||
            resumeAttempt.stateRevision !== input.expectedStateRevision ||
            resumeAttempt.profile !== profile ||
            !purposeMatches ||
            !commonBindingMatches ||
            !correctionBindingMatches ||
            !rereviewBindingMatches
          ) {
            return {
              ok: false,
              code: "identity_conflict",
              message: "Launching attempt does not match the exact requested resume binding."
            };
          }
          return {
            ok: true,
            state: current,
            value: {
              attempt: resumeAttempt,
              next: undefined,
              plan,
              resumeLaunching: true
            }
          };
        }
        const validation = validateFeatureSprintLegalActionTrigger(current, {
          planId: input.planId,
          actionId: input.expectedActionId,
          stateRevision: input.expectedStateRevision,
          expectedAction: input.expectedAction
        }, resolveNow());
        if (!validation.ok) {
          const code =
            validation.holdReason === "stale_action" || validation.error === "stale_action"
              ? "stale_action"
              : "stale_action";
          return {
            ok: false,
            code,
            message:
              validation.error === "stale_action" || validation.holdReason === "stale_action"
                ? "Legal action is stale; reload Next Legal Action before launching."
                : validation.error
          };
        }
        if (
          validation.next.action !== "launch_implementation" &&
          validation.next.action !== "launch_review" &&
          validation.next.action !== "launch_correction"
        ) {
          return {
            ok: false,
            code: "unsupported_action",
            message: `Kernel requires ${validation.next.action}, not a worker launch.`
          };
        }

        const open = getOpenFeatureSprintExecutionAttemptForPlan(current, input.planId);
        if (open && open.attemptId !== resumeAttempt?.attemptId) {
          return {
            ok: false,
            code: "open_attempt_exists",
            message: `Open execution attempt ${open.attemptId} (${open.status}) blocks a new launch.`
          };
        }

        const plan = validation.plan;
        const profile = buildRunnerProfile(
          input.runnerAgent,
          isReview ? "review" : "implementation"
        );
        const taskId = validation.next.executionContext?.taskId?.trim();
        const stepId =
          (taskId
            ? findTaskInFeatureSprintMap(plan.sprintMap, taskId)?.task.linkedStepId
            : undefined)?.trim() ?? plan.currentStepId?.trim();
        if ((isReview || isCorrection) && (!taskId || !stepId)) {
          return {
            ok: false,
            code: "claim_rejected",
            message: "Durable review/correction launch requires task and step identity."
          };
        }
        const foundTask = taskId
          ? findTaskInFeatureSprintMap(plan.sprintMap, taskId)?.task
          : undefined;
        const step = stepId ? plan.steps.find((item) => item.id === stepId) : undefined;
        let purpose: "implementation" | "initial_review" | "correction" | "rereview" =
          isCorrection ? "correction" : isReview ? "initial_review" : "implementation";
        let correctionCycle: number | undefined;
        let priorReviewAttemptId: string | undefined;
        let correctionAttemptId: string | undefined;
        let reviewCycleHandoffId: string | undefined;

        if (isCorrection) {
          if (!foundTask || !step) {
            return {
              ok: false,
              code: "handoff_missing",
              message: "Correction launch requires an exact task and linked step."
            };
          }
          const snapshot = buildReviewCycleHandoffSnapshot({
            data: current,
            plan,
            task: foundTask,
            step,
            now: nowIso()
          });
          if (!snapshot.ok) {
            return {
              ok: false,
              code: "handoff_incompatible",
              message: snapshot.error
            };
          }
          correctionCycle = snapshot.handoff.correctionCycle;
          priorReviewAttemptId = snapshot.handoff.reviewAttemptId;
          reviewCycleHandoffId = snapshot.handoff.handoffId;
        } else if (isReview && foundTask && step) {
          const cycle = getCanonicalCorrectionAttempt(foundTask, step);
          if (!cycle.ok) {
            return { ok: false, code: "handoff_incompatible", message: cycle.error };
          }
          if (cycle.attempt > 0) {
            purpose = "rereview";
            correctionCycle = cycle.attempt;
            priorReviewAttemptId = step.reviewCycleHandoff?.reviewAttemptId;
            correctionAttemptId = step.implementationProof?.sourceAttemptId;
            reviewCycleHandoffId =
              step.reviewCycleHandoff?.handoffId ??
              (step.reviewCycleHandoff && priorReviewAttemptId
                ? buildReviewCycleHandoffId({
                    planId: plan.id,
                    taskId: foundTask.id,
                    stepId: step.id,
                    clarifiedSpecRevision: plan.clarifiedSpec?.revision ?? -1,
                    reviewAttemptId: priorReviewAttemptId,
                    correctionCycle
                  })
                : undefined);
            const correctionAttempt = correctionAttemptId
              ? getFeatureSprintExecutionAttempt(current, correctionAttemptId)
              : undefined;
            if (!step.implementationProof || !correctionAttemptId) {
              return {
                ok: false,
                code: "correction_proof_missing",
                message: "Targeted rereview requires exact durable correction proof."
              };
            }
            if (
              !step.reviewCycleHandoff ||
              !priorReviewAttemptId ||
              !reviewCycleHandoffId ||
              !correctionAttempt ||
              correctionAttempt.purpose !== "correction" ||
              correctionAttempt.correctionCycle !== correctionCycle ||
              correctionAttempt.priorReviewAttemptId !== priorReviewAttemptId ||
              correctionAttempt.reviewCycleHandoffId !== reviewCycleHandoffId
            ) {
              return {
                ok: false,
                code: "handoff_incompatible",
                message: "Targeted rereview correction lineage is incomplete or incompatible."
              };
            }
          }
        }

        if (resumeAttempt) {
          if (
            resumeAttempt.status !== "claimed" ||
            resumeAttempt.actionId !== validation.next.actionId ||
            resumeAttempt.stateRevision !== validation.next.stateRevision ||
            resumeAttempt.profile !== profile ||
            resumeAttempt.cardId !== plan.cardId ||
            resumeAttempt.taskId !== taskId ||
            resumeAttempt.stepId !== stepId ||
            resumeAttempt.clarifiedSpecRevision !== plan.clarifiedSpec?.revision ||
            resumeAttempt.purpose !== purpose ||
            resumeAttempt.correctionCycle !== correctionCycle ||
            resumeAttempt.priorReviewAttemptId !== priorReviewAttemptId ||
            resumeAttempt.correctionAttemptId !== correctionAttemptId ||
            resumeAttempt.reviewCycleHandoffId !== reviewCycleHandoffId
          ) {
            return {
              ok: false,
              code: "identity_conflict",
              message: "Claimed attempt does not match the exact requested resume binding."
            };
          }
          return {
            ok: true,
            state: current,
            value: {
              attempt: resumeAttempt,
              next: validation.next,
              plan,
              resumeLaunching: false
            }
          };
        }

        const claimed = claimFeatureSprintExecutionAttempt(current, {
          planId: input.planId,
          actionId: validation.next.actionId,
          stateRevision: validation.next.stateRevision,
          profile,
          cardId: plan.cardId,
          stepId,
          taskId,
          phase:
            validation.next.executionContext?.phase ?? (isReview ? "review" : "implement"),
          clarifiedSpecRevision: plan.clarifiedSpec?.revision,
          purpose,
          correctionCycle,
          priorReviewAttemptId,
          correctionAttemptId,
          reviewCycleHandoffId,
          attemptId: createAttemptId(),
          now: nowIso()
        });
        if (!claimed.ok) {
          return {
            ok: false,
            code: "claim_rejected",
            message: claimed.error
          };
        }

        return {
          ok: true,
          state: claimed.state,
          value: {
            attempt: claimed.attempt,
              next: validation.next,
              plan,
              resumeLaunching: false
          }
        };
      });

      if (!claimMut.ok) {
        if (isStatePortFailure(claimMut)) {
          return failForStatePort("claim_persist_failed", claimMut);
        }
        const detail = claimMut.detailCode ?? "";
        if (detail === "stale_action" || claimMut.message.toLowerCase().includes("stale")) {
          return fail("stale_action", claimMut.message);
        }
        if (detail === "open_attempt_exists" || claimMut.message.includes("Open execution")) {
          return fail("open_attempt_exists", claimMut.message, { recoveryRecommended: true });
        }
        if (detail === "unsupported_action") {
          return fail("unsupported_action", claimMut.message);
        }
        if (detail === "identity_conflict") {
          return fail("identity_conflict", claimMut.message);
        }
        if (detail === "attempt_not_found") {
          return fail("attempt_not_found", claimMut.message);
        }
        if (detail === "claim_rejected") {
          return fail("claim_rejected", claimMut.message);
        }
        return fail("claim_rejected", claimMut.message);
      }

      lastState = claimMut.state;
      attemptId = claimMut.value.attempt.attemptId;
      audit?.("claim_persisted", { attemptId });

      // 3. Kernel apply + launching (persisted together)
      const launchMut = await options.state.mutate((current) => {
        if (claimMut.value.resumeLaunching) {
          const attempt = getFeatureSprintExecutionAttempt(current, attemptId!);
          if (!attempt || attempt.status !== "launching") {
            return {
              ok: false,
              code: "launching_persist_failed",
              message: "Exact launching attempt disappeared before resume."
            };
          }
          return { ok: true, state: current, value: { attempt } };
        }
        const applied = applyFeatureSprintLegalAction(
          current,
          buildApplyInputFromPresentation(claimMut.value.next!)
        );
        if (!applied.ok) {
          return { ok: false, code: "kernel_apply_failed", message: applied.error };
        }
        const launching = markFeatureSprintExecutionAttemptLaunching(
          applied.state,
          attemptId!,
          nowIso()
        );
        if (!launching.ok) {
          return { ok: false, code: "launching_persist_failed", message: launching.error };
        }
        return {
          ok: true,
          state: launching.state,
          value: { attempt: launching.attempt }
        };
      });

      if (!launchMut.ok) {
        if (isStatePortFailure(launchMut)) {
          return failForStatePort("launching_persist_failed", launchMut, {
            ...attemptSnapshot(lastState!, attemptId),
            recoveryRecommended: true
          });
        }
        const detail = launchMut.detailCode ?? "";
        if (detail === "kernel_apply_failed" && attemptId) {
          await options.state.mutate((current) => {
            const ambiguous = markFeatureSprintExecutionAttemptAmbiguous(
              current,
              attemptId!,
              launchMut.message
            );
            if (!ambiguous.ok) {
              return { ok: false, code: "persist_failed", message: ambiguous.error };
            }
            return { ok: true, state: ambiguous.state, value: null };
          });
        }
        return fail(
          detail === "launching_persist_failed" ? "launching_persist_failed" : "kernel_apply_failed",
          launchMut.message,
          {
            ...attemptSnapshot(lastState!, attemptId),
            recoveryRecommended: true
          }
        );
      }
      lastState = launchMut.state;

      // 4. Build packet/request from authoritative post-apply state
      const plan = lastState.featureSprintPlans.find((p) => p.id === input.planId);
      if (!plan) {
        return fail("packet_build_failed", `Plan not found after launch apply: ${input.planId}`, {
          ...attemptSnapshot(lastState!, attemptId),
          recoveryRecommended: true
        });
      }

      const project = getProjectForCard(lastState, plan.cardId);
      const phase = isReview ? ("review" as const) : ("implement" as const);
      if (!isReview && !project?.repoPath?.trim()) {
        return fail("packet_build_failed", "Add project repo path before running implementation.", {
          ...attemptSnapshot(lastState, attemptId),
          recoveryRecommended: true
        });
      }

      const attempt = getFeatureSprintExecutionAttempt(lastState, attemptId!);
      if (!attempt) {
        return fail("attempt_not_found", "Claimed attempt missing after launching persist.", {
          attemptId,
          recoveryRecommended: true
        });
      }
      const reviewTaskId = attempt.taskId?.trim();
      if (isCorrection) {
        const correctionStep = attempt.stepId
          ? plan.steps.find((item) => item.id === attempt.stepId)
          : undefined;
        const handoff = correctionStep?.reviewCycleHandoff;
        if (
          !handoff ||
          handoff.handoffId !== attempt.reviewCycleHandoffId ||
          handoff.reviewAttemptId !== attempt.priorReviewAttemptId ||
          handoff.correctionCycle !== attempt.correctionCycle ||
          handoff.planId !== attempt.planId ||
          handoff.taskId !== attempt.taskId ||
          handoff.stepId !== attempt.stepId ||
          handoff.clarifiedSpecRevision !== attempt.clarifiedSpecRevision
        ) {
          return fail(
            handoff ? "handoff_incompatible" : "handoff_missing",
            "Persisted correction handoff does not exactly match the durable correction claim.",
            {
              ...attemptSnapshot(lastState, attemptId),
              recoveryRecommended: true
            }
          );
        }
      }

      // Reserve a linked worktree before any runner-history row or provider launch.
      // The returned workspace becomes immutable attempt ownership in a separate durable mutation.
      let workspaceAttempt = attempt;
      if (requiresWorkspace && !workspaceAttempt.workspaceBinding) {
        if (!project?.repoPath?.trim()) {
          return fail("workspace_reservation_failed", "Add project repo path before reserving implementation workspace.", {
            ...attemptSnapshot(lastState, attemptId),
            recoveryRecommended: true
          });
        }
        const reserved = await options.runner.reserveWorkspace({
          repoPath: project.repoPath,
          worktree: { enabled: true },
          cardId: plan.cardId,
          planId: plan.id
        });
        if (!reserved.ok) {
          const failed = await options.state.mutate((current) => {
            const attached = attachFeatureSprintExecutionAttemptResponse(current, attemptId!, {
              ok: false,
              profile: workspaceAttempt.profile,
              error: reserved.error,
              startedAt: nowIso(),
              completedAt: nowIso(),
              terminationReason: "worktree_invalid",
              failureClass: "runner",
              resultUsability: "unusable"
            });
            return attached.ok
              ? { ok: true as const, state: attached.state, value: null }
              : { ok: false as const, code: "workspace_reservation_failed", message: attached.error };
          });
          return fail(
            "workspace_reservation_failed",
            reserved.error,
            {
              ...attemptSnapshot(failed.ok ? failed.state : lastState, attemptId),
              recoveryRecommended: !failed.ok
            }
          );
        }
        const bindingMut = await options.state.mutate((current) => {
          const currentAttempt = getFeatureSprintExecutionAttempt(current, attemptId!);
          if (!currentAttempt) {
            return { ok: false as const, code: "workspace_binding_failed", message: "Attempt disappeared before workspace binding persisted." };
          }
          const attached = attachFeatureSprintExecutionAttemptWorkspaceBinding(current, {
            attemptId: attemptId!,
            expectedBinding: buildAttemptBindingFromAttempt(currentAttempt),
            workspaceBinding: reserved.workspaceBinding,
            now: nowIso()
          });
          return attached.ok
            ? { ok: true as const, state: attached.state, value: attached.attempt }
            : { ok: false as const, code: "workspace_binding_failed", message: attached.error };
        });
        if (!bindingMut.ok) {
          return isStatePortFailure(bindingMut)
            ? failForStatePort("workspace_binding_failed", bindingMut, {
                ...attemptSnapshot(lastState, attemptId),
                recoveryRecommended: true
              })
            : fail("workspace_binding_failed", bindingMut.message, {
                ...attemptSnapshot(lastState, attemptId),
                recoveryRecommended: true
              });
        }
        lastState = bindingMut.state;
        workspaceAttempt = bindingMut.value;
        audit?.("workspace_binding_persisted", {
          attemptId,
          worktreePath: workspaceAttempt.workspaceBinding?.worktreePath,
          branchName: workspaceAttempt.workspaceBinding?.branchName
        });
      }
      const packet = isCorrection
        ? buildFeatureStepCorrectionHandoffPacket(lastState, plan.id, attempt.stepId)
        : isReview && attempt.purpose === "rereview"
          ? buildFeatureStepRereviewHandoffPacket(lastState, plan.id, attempt.stepId, {
              verdictOwnership:
                attemptId &&
                attempt.taskId &&
                attempt.stepId &&
                attempt.clarifiedSpecRevision !== undefined &&
                attempt.correctionCycle &&
                attempt.priorReviewAttemptId &&
                attempt.correctionAttemptId &&
                attempt.reviewCycleHandoffId
                  ? {
                      attemptId,
                      planId: plan.id,
                      taskId: attempt.taskId,
                      stepId: attempt.stepId,
                      clarifiedSpecRevision: attempt.clarifiedSpecRevision,
                      correctionCycle: attempt.correctionCycle,
                      priorReviewAttemptId: attempt.priorReviewAttemptId,
                      correctionAttemptId: attempt.correctionAttemptId,
                      reviewCycleHandoffId: attempt.reviewCycleHandoffId
                    }
                  : undefined
            })
          : isReview
            ? buildFeatureStepReviewPacket(lastState, plan.id, attempt.stepId, undefined, {
            verdictOwnership:
              attemptId &&
              reviewTaskId &&
              attempt.stepId &&
              plan.clarifiedSpec
                ? {
                    attemptId,
                    planId: plan.id,
                    taskId: reviewTaskId,
                    stepId: attempt.stepId,
                    clarifiedSpecRevision: plan.clarifiedSpec.revision
                  }
                : undefined
          })
            : buildFeatureStepImplementationPacket(lastState, plan.id, plan.currentStepId);
      if (!packet.ok) {
        return fail(
          isCorrection
            ? /missing/i.test(packet.error)
              ? "handoff_missing"
              : "handoff_incompatible"
            : attempt.purpose === "rereview"
              ? "rereview_packet_build_failed"
              : "packet_build_failed",
          packet.error,
          {
          ...attemptSnapshot(lastState, attemptId),
          recoveryRecommended: true
          }
        );
      }

      const executionContextResult = buildFeatureSprintRunnerExecutionContext({
        plan,
        phase,
        stepId: attempt.stepId ?? plan.currentStepId
      });
      if (!executionContextResult.ok) {
        return fail("packet_build_failed", executionContextResult.error, {
          ...attemptSnapshot(lastState, attemptId),
          recoveryRecommended: true
        });
      }

      const binding = buildAttemptBindingFromAttempt(workspaceAttempt);
      const profile = workspaceAttempt.profile;

      // 5. Persist the exact history identity before the external launch. Running is
      // deliberately recorded only after the runner port has accepted the launch call.
      const historyMut = await options.state.mutate((current) => {
        const history = createFeatureSprintRunnerRun(current, {
          profile,
          cardId: plan.cardId,
          ...historyAttributionFromExecutionContext(executionContextResult.context),
          planId: plan.id,
          stepId: workspaceAttempt.stepId ?? plan.currentStepId,
          repoPath: workspaceAttempt.workspaceBinding?.repoPath ?? project?.repoPath,
          workspaceBinding: workspaceAttempt.workspaceBinding
        });
        if (!history.ok) {
          return {
            ok: false,
            code: "history_create_failed",
            message: history.error
          };
        }
        const linked = linkFeatureSprintExecutionAttemptHistoryRun(
          history.state,
          attemptId!,
          history.runId,
          nowIso()
        );
        if (!linked.ok) {
          return { ok: false, code: "running_persist_failed", message: linked.error };
        }
        return {
          ok: true,
          state: linked.state,
          value: { historyRunId: history.runId, attempt: linked.attempt }
        };
      });

      if (!historyMut.ok) {
        if (isStatePortFailure(historyMut)) {
          return failForStatePort("running_persist_failed", historyMut, {
            ...attemptSnapshot(lastState, attemptId),
            recoveryRecommended: true
          });
        }
        const detail = historyMut.detailCode;
        return fail(
          detail === "history_create_failed" ? "history_create_failed" : "running_persist_failed",
          historyMut.message,
          { ...attemptSnapshot(lastState, attemptId), recoveryRecommended: true }
        );
      }
      lastState = historyMut.state;
      historyRunId = historyMut.value.historyRunId;
      audit?.("history_linked", { attemptId, historyRunId });

      // 6. Runner POST with exact attemptId + binding
      const request: FeatureSprintRunnerRequest = {
        profile,
        promptMarkdown: packet.markdown,
        cardId: plan.cardId,
        planId: plan.id,
        stepId: workspaceAttempt.stepId ?? plan.currentStepId,
        repoPath: workspaceAttempt.workspaceBinding?.repoPath ?? project?.repoPath,
        executionContext: executionContextResult.context,
        attemptId: attemptId!,
        attemptBinding: binding,
        workspaceBinding: workspaceAttempt.workspaceBinding,
        ...(isReview
          ? {}
          : {
              worktree: { enabled: true },
              verificationCommands: project?.verificationCommands ?? [],
              runVerification: Boolean(project?.verificationCommands?.length)
            })
      };

      // Calling the runner port is the existing launch-acceptance boundary. Do this
      // only after binding and history are durable, then persist running before wait.
      transportMayHaveOccurred = true;
      const responsePromise = options.runner.run(request);
      const runningMut = await options.state.mutate((current) => {
        const running = markFeatureSprintExecutionAttemptRunning(current, attemptId!, nowIso());
        return running.ok
          ? { ok: true as const, state: running.state, value: running.attempt }
          : { ok: false as const, code: "running_persist_failed", message: running.error };
      });
      if (!runningMut.ok) {
        void responsePromise.catch(() => undefined);
        return isStatePortFailure(runningMut)
          ? failForStatePort("running_persist_failed", runningMut, {
              ...attemptSnapshot(lastState, attemptId),
              historyRunId,
              runnerTransportMayHaveOccurred: true,
              recoveryRecommended: true
            })
          : fail("running_persist_failed", runningMut.message, {
              ...attemptSnapshot(lastState, attemptId),
              historyRunId,
              runnerTransportMayHaveOccurred: true,
              recoveryRecommended: true
            });
      }
      lastState = runningMut.state;
      audit?.("running_persisted", { attemptId, historyRunId });
      const response = await responsePromise;
      audit?.("runner_response", { attemptId, ok: response.ok });

      if (
        !response.ok &&
        typeof response.error === "string" &&
        /already bound|identity/i.test(response.error)
      ) {
        return fail("identity_conflict", response.error, {
          ...attemptSnapshot(lastState, attemptId),
          historyRunId,
          runnerTransportMayHaveOccurred: true,
          recoveryRecommended: true
        });
      }

      // 7. Attach response (preserve recovered success)
      const attachMut = await options.state.mutate<{
        attempt: HarnessFeatureSprintExecutionAttempt;
        preservedRecoveredSuccess: boolean;
        response: FeatureSprintRunnerResponse;
      }>((current) => {
        const existing = getFeatureSprintExecutionAttempt(current, attemptId!);
        if (shouldPreserveRecoveredRunnerSuccess(existing, response)) {
          return {
            ok: true,
            state: current,
            value: {
              attempt: existing!,
              preservedRecoveredSuccess: true,
              response: existing!.result ?? response
            }
          };
        }
        const attached = attachFeatureSprintExecutionAttemptResponse(
          current,
          attemptId!,
          response,
          { runnerRunId: response.runId }
        );
        if (!attached.ok) {
          return { ok: false, code: "response_attach_failed", message: attached.error };
        }
        return {
          ok: true,
          state: attached.state,
          value: {
            attempt: attached.attempt,
            preservedRecoveredSuccess: false,
            response
          }
        };
      });

      if (!attachMut.ok) {
        const partial = {
          ...attemptSnapshot(lastState, attemptId),
          historyRunId,
          runnerTransportMayHaveOccurred: true,
          recoveryRecommended: true,
          response
        };
        return isStatePortFailure(attachMut)
          ? failForStatePort("response_attach_failed", attachMut, partial)
          : fail("response_attach_failed", attachMut.message, partial);
      }
      lastState = attachMut.state;
      const preserved = attachMut.value.preservedRecoveredSuccess;
      const effectiveResponse = attachMut.value.response;

      // 8. Complete history synchronously before optional review staging.
      const completeMut = await options.state.mutate((current) => {
        let next = current;
        if (historyRunId) {
          const existingRun = next.featureSprintRunnerRuns.find((run) => run.id === historyRunId);
          if (!shouldPreserveSucceededRunnerHistory(existingRun, response)) {
            const completed = completeFeatureSprintRunnerRun(next, historyRunId, response);
            if (!completed.ok) {
              return { ok: false, code: "history_complete_failed", message: completed.error };
            }
            next = completed.state;
          }
        }

        return {
          ok: true,
          state: next,
          value: null
        };
      });

      if (!completeMut.ok) {
        const partial = {
          ...attemptSnapshot(attachMut.state, attemptId),
          historyRunId,
          runnerTransportMayHaveOccurred: true,
          recoveryRecommended: true,
          response: effectiveResponse,
          responseDurable: true
        };
        return isStatePortFailure(completeMut)
          ? failForStatePort("history_complete_failed", completeMut, partial)
          : fail("history_complete_failed", completeMut.message, partial);
      }
      lastState = completeMut.state;

      let reviewStagedOnStepId: string | undefined;
      if (
        isReview &&
        effectiveResponse.ok &&
        effectiveResponse.outputText?.trim() &&
        attemptId
      ) {
        const stageMut = await options.state.mutate((current) =>
          stageReviewOutput(current, attemptId!, effectiveResponse.outputText!.trim())
        );
        if (!stageMut.ok) {
          const partial = {
            ...attemptSnapshot(lastState, attemptId),
            historyRunId,
            runnerTransportMayHaveOccurred: true,
            recoveryRecommended: false,
            response: effectiveResponse,
            responseDurable: true
          };
          return isStatePortFailure(stageMut)
            ? failForStatePort("review_stage_failed", stageMut, partial)
            : fail("review_stage_failed", stageMut.message, partial);
        }
        lastState = stageMut.state;
        reviewStagedOnStepId = stageMut.value.reviewStagedOnStepId;
      }

      if (isAmbiguousTransportFailure(response) && !preserved) {
        return fail("transport_ambiguous", response.error ?? "Transport-ambiguous runner failure.", {
          ...attemptSnapshot(lastState, attemptId),
          historyRunId,
          runnerTransportMayHaveOccurred: true,
          recoveryRecommended: true,
          response,
          responseDurable: true
        });
      }

      if (!effectiveResponse.ok && !preserved) {
        return fail("runner_rejected", effectiveResponse.error ?? "Runner rejected execution.", {
          ...attemptSnapshot(lastState, attemptId),
          historyRunId,
          runnerTransportMayHaveOccurred: true,
          recoveryRecommended: false,
          response: effectiveResponse,
          responseDurable: true
        });
      }

      const finalAttempt = getFeatureSprintExecutionAttempt(lastState, attemptId!);
      const outputText = isReview
        ? effectiveResponse.outputText
        : effectiveResponse.ok
          ? composeImplementationRunnerOutputSummary(effectiveResponse)
          : undefined;

      return {
        ok: true,
        code: "response_received",
        attemptId: attemptId!,
        historyRunId,
        attemptStatus: finalAttempt?.status ?? "response_received",
        response: effectiveResponse,
        outputText,
        reviewStagedOnStepId,
        preservedRecoveredSuccess: preserved,
        state: lastState
      };
    } finally {
      guard.release();
    }
  }

  async function recover(
    input: FeatureSprintWorkerRecoverInput
  ): Promise<FeatureSprintWorkerRecoverResult> {
    const read = await options.state.read();
    if (!read.ok) {
      return failForStatePort(
        read.code === "session_not_loaded" ? "session_not_loaded" : "recovery_persist_failed",
        read
      );
    }

    const local = getFeatureSprintExecutionAttempt(read.state, input.attemptId);
    if (!local || local.planId !== input.planId) {
      return fail("attempt_not_found", `No local attempt ${input.attemptId} for plan ${input.planId}.`);
    }

    // Status lookup only — never launch.
    const status = await options.runner.getAttemptStatus(input.attemptId);

    if (status.attemptId !== input.attemptId) {
      return fail(
        "identity_conflict",
        "Runner status attemptId does not match the exact local durable attempt.",
        {
          attemptId: input.attemptId,
          attemptStatus: local.status,
          historyRunId: local.historyRunId,
          runnerTransportMayHaveOccurred: false,
          recoveryRecommended: false
        }
      );
    }

    if (isImplementationProfile(local.profile)) {
      const bindingProblem = !local.workspaceBinding
        ? "Open legacy implementation attempt has no durable workspace binding."
        : status.status !== "unknown" &&
            (!status.workspaceBinding ||
              !featureSprintWorkspaceBindingsEqual(status.workspaceBinding, local.workspaceBinding))
          ? "Runner status workspace identity is missing or conflicts with the durable attempt."
          : undefined;
      if (bindingProblem) {
        const marked = await options.state.mutate((current) => {
          const ambiguous = markFeatureSprintExecutionAttemptAmbiguous(
            current,
            input.attemptId,
            bindingProblem!
          );
          return ambiguous.ok
            ? { ok: true as const, state: ambiguous.state, value: ambiguous.attempt }
            : { ok: false as const, code: "persist_failed", message: ambiguous.error };
        });
        const partial = {
          attemptId: input.attemptId,
          attemptStatus: local.status,
          historyRunId: local.historyRunId,
          recoveryRecommended: true
        };
        if (!marked.ok) {
          return isStatePortFailure(marked)
            ? failForStatePort("recovery_persist_failed", marked, partial)
            : fail("recovery_persist_failed", marked.message, partial);
        }
        return fail("identity_conflict", bindingProblem, {
          ...partial,
          attemptStatus: marked.value.status
        });
      }
    }

    if (status.status === "identity_conflict" || status.identityConflict) {
      return fail(
        "identity_conflict",
        status.error ?? "Runner identity conflict for this attemptId.",
        {
          attemptId: input.attemptId,
          attemptStatus: local.status,
          historyRunId: local.historyRunId,
          runnerTransportMayHaveOccurred: false,
          recoveryRecommended: false
        }
      );
    }

    if (status.status === "unknown" || status.status === "interrupted") {
      const linkedHistory = local.historyRunId
        ? read.state.featureSprintRunnerRuns.find((run) => run.id === local.historyRunId)
        : undefined;
      if (hasPersistedRecoveredRunnerSuccess(local)) {
        return {
          ok: true,
          code: "preserved_success",
          attemptId: input.attemptId,
          attemptStatus: local.status,
          response: local.result,
          outputText: isReviewProfile(local.profile)
            ? local.result?.outputText
            : local.result
              ? composeImplementationRunnerOutputSummary(local.result)
              : undefined,
          historyRunId: local.historyRunId,
          historyRepairSkipped:
            linkedHistory && !hasSucceededRunnerHistory(linkedHistory)
              ? "Durable attempt success was preserved; linked history is not succeeded."
              : undefined,
          state: read.state,
          message: `Preserved durable success after runner reported ${status.status}. No provider relaunch.`
        };
      }

      const marked = await options.state.mutate((current) => {
        const ambiguous = markFeatureSprintExecutionAttemptAmbiguous(
          current,
          input.attemptId,
          status.error ??
            (status.status === "interrupted"
              ? "Attempt interrupted on runner restart."
              : "Runner does not know this attemptId.")
        );
        if (!ambiguous.ok) {
          return { ok: false, code: "persist_failed", message: ambiguous.error };
        }
        return { ok: true, state: ambiguous.state, value: ambiguous.attempt };
      });
      if (!marked.ok) {
        const partial = {
          attemptId: input.attemptId,
          attemptStatus: local.status,
          recoveryRecommended: true
        };
        return isStatePortFailure(marked)
          ? failForStatePort("recovery_persist_failed", marked, partial)
          : fail("status_ambiguous", marked.message, partial);
      }
      return fail("status_ambiguous", status.error ?? `Attempt status: ${status.status}.`, {
        attemptId: input.attemptId,
        attemptStatus: "ambiguous",
        historyRunId: marked.value.historyRunId,
        recoveryRecommended: true
      });
    }

    if (status.status === "claimed" || status.status === "running") {
      return {
        ok: true,
        code: "waiting",
        attemptId: input.attemptId,
        attemptStatus: local.status,
        historyRunId: local.historyRunId,
        state: read.state,
        message: `Attempt status: ${status.status}. No automatic relaunch.`
      };
    }

    if ((status.status === "completed" || status.status === "failed") && status.result) {
      const response = status.result;
      const replay = classifyPersistedRecoveredRunnerSuccessReplay(
        read.state,
        local,
        response,
        status.runId
      );
      if (replay === "conflict") {
        return fail(
          "identity_conflict",
          "Runner completed result conflicts with the already persisted successful response.",
          {
            attemptId: input.attemptId,
            attemptStatus: local.status,
            historyRunId: local.historyRunId,
            runnerTransportMayHaveOccurred: false,
            recoveryRecommended: false,
            response
          }
        );
      }

      let recoveredValue = {
        attempt: local,
        historyRunId: local.historyRunId,
        historyRepaired: false,
        transportLossRepaired: false,
        historyRepairSkipped: undefined as string | undefined
      };
      let authoritativeState = read.state;
      let stateMutated = false;

      if (replay !== "equivalent" && replay !== "preserve_existing") {
        const recovered = await options.state.mutate((current) => {
          const applied = applyRecoveredFeatureSprintRunnerStatus(current, {
            attemptId: input.attemptId,
            statusAttemptId: status.attemptId,
            result: response,
            runnerRunId: status.runId
          });
          if (!applied.ok) {
            return {
              ok: false,
              code: applied.identityConflict ? "identity_conflict" : "history_repair_failed",
              message: applied.error
            };
          }

          return {
            ok: true,
            state: applied.state,
            value: {
              attempt: applied.attempt,
              historyRunId: applied.historyRunId,
              historyRepaired: applied.historyRepaired,
              transportLossRepaired: applied.transportLossRepaired,
              historyRepairSkipped: applied.historyRepairSkipped
            }
          };
        });

        if (!recovered.ok) {
          const partial = {
            attemptId: input.attemptId,
            attemptStatus: local.status,
            historyRunId: local.historyRunId,
            recoveryRecommended: true,
            response
          };
          if (isStatePortFailure(recovered)) {
            return failForStatePort("recovery_persist_failed", recovered, partial);
          }
          return fail(
            recovered.detailCode === "identity_conflict"
              ? "identity_conflict"
              : "history_repair_failed",
            recovered.message,
            partial
          );
        }

        recoveredValue = recovered.value;
        authoritativeState = recovered.state;
        stateMutated = true;
      }

      let reviewStagedOnStepId: string | undefined;

      if (
        response.ok &&
        isReviewProfile(recoveredValue.attempt.profile) &&
        response.outputText?.trim()
      ) {
        const trimmedOutput = response.outputText.trim();
        const stageStatus = inspectReviewOutputStage(
          authoritativeState,
          input.attemptId,
          trimmedOutput
        );
        if (stageStatus === "already_staged") {
          reviewStagedOnStepId = recoveredValue.attempt.stepId;
        } else if (stageStatus === "needs_staging") {
          const staged = await options.state.mutate((current) =>
            stageReviewOutput(current, input.attemptId, trimmedOutput)
          );
          if (!staged.ok) {
            const partial = {
              ...attemptSnapshot(authoritativeState, input.attemptId),
              runnerTransportMayHaveOccurred: false,
              recoveryRecommended: false,
              response,
              responseDurable: true
            };
            return isStatePortFailure(staged)
              ? failForStatePort("review_stage_failed", staged, partial)
              : fail("review_stage_failed", staged.message, partial);
          }
          authoritativeState = staged.state;
          reviewStagedOnStepId = staged.value.reviewStagedOnStepId;
          stateMutated = true;
        }
      }

      const outputText = isReviewProfile(recoveredValue.attempt.profile)
        ? response.outputText
        : response.ok
          ? composeImplementationRunnerOutputSummary(response)
          : undefined;

      return {
        ok: true,
        code: stateMutated ? "recovered" : "preserved_success",
        attemptId: input.attemptId,
        attemptStatus: recoveredValue.attempt.status,
        response,
        outputText,
        reviewStagedOnStepId,
        historyRunId: recoveredValue.historyRunId,
        historyRepaired: recoveredValue.historyRepaired,
        transportLossRepaired: recoveredValue.transportLossRepaired,
        historyRepairSkipped: recoveredValue.historyRepairSkipped,
        state: authoritativeState
      };
    }

    return {
      ok: true,
      code: "waiting",
      attemptId: input.attemptId,
      attemptStatus: local.status,
      historyRunId: local.historyRunId,
      state: read.state,
      message: `Attempt status: ${status.status}. No automatic relaunch.`
    };
  }

  return { launch, recover };
}

/** Default HTTP runner port using the existing runner client. */
export function createHttpFeatureSprintWorkerRunnerPort(deps: {
  reserveWorkspace: FeatureSprintWorkerRunnerPort["reserveWorkspace"];
  run: (request: FeatureSprintRunnerRequest) => Promise<FeatureSprintRunnerResponse>;
  getAttemptStatus: (attemptId: string) => Promise<FeatureSprintAttemptStatusResponse>;
}): FeatureSprintWorkerRunnerPort {
  return {
    reserveWorkspace: (request) => deps.reserveWorkspace(request),
    run: (request) => deps.run(request),
    getAttemptStatus: (attemptId) => deps.getAttemptStatus(attemptId)
  };
}
