import {
  applyFeatureSprintLegalAction,
  type ReviewVerdictArtifact
} from "../../core/featureSprintApplyLegalAction";
import {
  getFeatureSprintExecutionAttempt,
  historyConflictsWithFeatureSprintExecutionAttempt,
  reconcileFeatureSprintExecutionAttempt
} from "../../core/featureSprintExecutionAttempt";
import { findTaskInFeatureSprintMap } from "../../core/featureSprintMap";
import { buildApplyInputFromPresentation } from "../../core/featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import {
  parseFeatureReviewVerdictBlock,
  type FeatureReviewVerdictImport
} from "../../core/featureSprintOrchestrator";
import {
  capGitMetadataFields,
  hasStructuredFeatureSprintRunnerEnvelope,
  isReviewProfile,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import {
  buildStoredOutputFields,
  markFeatureSprintRunnerRunImported
} from "../../core/featureSprintRunnerHistory";
import {
  resolvePlanStateRevision,
  type HarnessFeatureSprintNextLegalAction
} from "../../core/featureSprintTaskContract";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintReviewStatus,
  HarnessFeatureSprintRunnerRun,
  HarnessFeatureSprintStep
} from "../../core/types";
import type {
  FeatureSprintOrchestrationStatePort,
  FeatureSprintStatePortFailure
} from "./featureSprintOrchestrationStatePort";

const REVIEW_FENCE = /```feature-review-verdict\s*([\s\S]*?)```/gi;
const SUPPORTED = new Set<HarnessFeatureSprintReviewStatus>([
  "accepted",
  "needs_changes",
  "blocked"
]);

export type FeatureSprintReviewVerdictIngestionFailureCode =
  | "state_unavailable"
  | "attempt_not_found"
  | "attempt_not_ready"
  | "attempt_failed"
  | "wrong_attempt_kind"
  | "ownership_mismatch"
  | "history_missing"
  | "history_incompatible"
  | "malformed_review_artifact"
  | "multiple_review_artifacts"
  | "unsupported_classification"
  | "stale_action"
  | "verdict_build_failed"
  | "verdict_apply_failed"
  | "reconcile_failed"
  | "history_import_failed"
  | "persist_failed"
  | "conflicting_existing_verdict";

export type FeatureSprintReviewVerdictIngestionInput = {
  planId: string;
  attemptId: string;
  expectedActionId?: string;
  expectedStateRevision?: number;
};

type DurableFlags = {
  verdictDurable: boolean;
  importedOwnerDurable: boolean;
  reconciliationDurable: boolean;
  historyImportDurable: boolean;
};

export type FeatureSprintReviewVerdictIngestionSuccess = DurableFlags & {
  ok: true;
  code: "verdict_ingested" | "already_ingested";
  planId: string;
  attemptId: string;
  taskId: string;
  stepId: string;
  historyRunId: string;
  classification: Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  stateRevision: number;
  next: HarnessFeatureSprintNextLegalAction;
  state: LifeHarnessData;
};

export type FeatureSprintReviewVerdictIngestionFailure = DurableFlags & {
  ok: false;
  code: FeatureSprintReviewVerdictIngestionFailureCode;
  message: string;
  planId: string;
  attemptId: string;
  taskId?: string;
  stepId?: string;
  historyRunId?: string;
  classification?: Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  stateRevision?: number;
  next?: HarnessFeatureSprintNextLegalAction;
  recoveryGuidance: string;
};

export type FeatureSprintReviewVerdictIngestionResult =
  | FeatureSprintReviewVerdictIngestionSuccess
  | FeatureSprintReviewVerdictIngestionFailure;

export type CreateFeatureSprintReviewVerdictIngestionOptions = {
  state: FeatureSprintOrchestrationStatePort;
  now?: () => Date;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
};

type Prepared = {
  kind: "ready" | "already_ingested" | "finish_only";
  plan: HarnessFeatureSprintPlan;
  attempt: HarnessFeatureSprintExecutionAttempt;
  step: HarnessFeatureSprintStep;
  history: HarnessFeatureSprintRunnerRun;
  parsed: FeatureReviewVerdictImport;
  classification: Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  artifact: ReviewVerdictArtifact;
  next?: HarnessFeatureSprintNextLegalAction;
};

function failure(
  input: FeatureSprintReviewVerdictIngestionInput,
  code: FeatureSprintReviewVerdictIngestionFailureCode,
  message: string,
  partial: Partial<FeatureSprintReviewVerdictIngestionFailure> = {}
): FeatureSprintReviewVerdictIngestionFailure {
  return {
    ok: false,
    code,
    message,
    planId: input.planId,
    attemptId: input.attemptId,
    taskId: partial.taskId,
    stepId: partial.stepId,
    historyRunId: partial.historyRunId,
    classification: partial.classification,
    verdictDurable: partial.verdictDurable ?? false,
    importedOwnerDurable: partial.importedOwnerDurable ?? false,
    reconciliationDurable: partial.reconciliationDurable ?? false,
    historyImportDurable: partial.historyImportDurable ?? false,
    stateRevision: partial.stateRevision,
    next: partial.next,
    recoveryGuidance:
      partial.recoveryGuidance ??
      "Inspect the durable review response, then use Review Import and Import review verdict as the manual recovery path."
  };
}

function fromPort(
  input: FeatureSprintReviewVerdictIngestionInput,
  portFailure: FeatureSprintStatePortFailure
): FeatureSprintReviewVerdictIngestionFailure {
  const unavailable =
    portFailure.code === "session_not_loaded" || portFailure.code === "read_failed";
  return failure(
    input,
    unavailable ? "state_unavailable" : "persist_failed",
    portFailure.message,
    {
      recoveryGuidance: unavailable
        ? "Load authoritative Life Harness state before retrying verdict ingestion."
        : "Reload authoritative state and retry; the atomic verdict mutation was not persisted."
    }
  );
}

function cleanOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)])
    );
  }
  return value;
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function historyMatches(
  history: HarnessFeatureSprintRunnerRun,
  response: FeatureSprintRunnerResponse
): boolean {
  const stored = buildStoredOutputFields(response.outputText);
  const metadata = capGitMetadataFields(response);
  return (
    history.status === "succeeded" &&
    history.profile === response.profile &&
    history.outputText === stored.outputText &&
    history.completedAt === response.completedAt &&
    history.diffStat === cleanOptional(metadata.diffStat) &&
    history.gitStatus === cleanOptional(metadata.gitStatus) &&
    equal(history.changedFiles ?? [], metadata.changedFiles ?? []) &&
    equal(history.verificationResults ?? [], metadata.verificationResults ?? [])
  );
}

function expectedVerdict(parsed: FeatureReviewVerdictImport): string {
  const followUps = (parsed.followUps ?? []).map((item) => item.trim()).filter(Boolean);
  return followUps.length
    ? `${parsed.verdict.trim()}\n\nFollow-ups:\n${followUps.map((item) => `- ${item}`).join("\n")}`
    : parsed.verdict.trim();
}

function parseStrict(
  text: string
):
  | { ok: true; parsed: FeatureReviewVerdictImport }
  | {
      ok: false;
      code:
        | "malformed_review_artifact"
        | "multiple_review_artifacts"
        | "unsupported_classification";
      message: string;
    } {
  const blocks = [...text.matchAll(new RegExp(REVIEW_FENCE.source, "gi"))];
  if (blocks.length === 0) {
    return {
      ok: false,
      code: "malformed_review_artifact",
      message: "Automatic review import requires one feature-review-verdict fence."
    };
  }
  if (blocks.length > 1) {
    return {
      ok: false,
      code: "multiple_review_artifacts",
      message: "Automatic review import rejects multiple verdict artifacts."
    };
  }
  let raw: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(blocks[0]![1]!.trim());
    raw = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    // handled below
  }
  const status = typeof raw?.status === "string" ? raw.status.trim() : "";
  if (status && !SUPPORTED.has(status as HarnessFeatureSprintReviewStatus)) {
    return {
      ok: false,
      code: "unsupported_classification",
      message: `Unsupported review classification: ${status}.`
    };
  }
  const parsed = parseFeatureReviewVerdictBlock(text);
  if (!raw || !parsed || !SUPPORTED.has(parsed.status)) {
    return {
      ok: false,
      code: "malformed_review_artifact",
      message: "The feature-review-verdict fence is malformed or missing required verdict fields."
    };
  }
  return { ok: true, parsed };
}

function prepare(
  data: LifeHarnessData,
  input: FeatureSprintReviewVerdictIngestionInput,
  timestamp: string
): { ok: true; prepared: Prepared } | { ok: false; result: FeatureSprintReviewVerdictIngestionFailure } {
  const plan = data.featureSprintPlans.find((item) => item.id === input.planId);
  const attempt = getFeatureSprintExecutionAttempt(data, input.attemptId);
  const revision = plan ? resolvePlanStateRevision(plan) : undefined;
  if (!attempt) {
    return { ok: false, result: failure(input, "attempt_not_found", "Review attempt not found.", { stateRevision: revision }) };
  }
  if (!plan || attempt.planId !== input.planId) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Attempt does not belong to the requested plan.", { stateRevision: revision }) };
  }
  const partial = {
    taskId: attempt.taskId,
    stepId: attempt.stepId,
    historyRunId: attempt.historyRunId,
    stateRevision: revision
  };
  if (!isReviewProfile(attempt.profile)) {
    return { ok: false, result: failure(input, "wrong_attempt_kind", "Only durable review attempts can supply review verdicts.", partial) };
  }
  if (attempt.status === "failed" || attempt.result?.ok === false) {
    return { ok: false, result: failure(input, "attempt_failed", "Failed review attempts cannot supply verdicts.", partial) };
  }
  if (attempt.status !== "response_received" && attempt.status !== "reconciled") {
    return { ok: false, result: failure(input, "attempt_not_ready", `Review attempt status ${attempt.status} is not ready.`, partial) };
  }
  if (
    !attempt.result?.ok ||
    !hasStructuredFeatureSprintRunnerEnvelope(attempt.result) ||
    attempt.phase !== "review" ||
    !attempt.taskId ||
    !attempt.stepId ||
    attempt.result.profile !== attempt.profile ||
    (attempt.cardId && attempt.cardId !== plan.cardId)
  ) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Review attempt ownership or structured response is incomplete.", partial) };
  }
  const audit = plan.actionAuditLog?.find(
    (entry) =>
      entry.actionId === attempt.actionId &&
      entry.action === "launch_review" &&
      entry.result === "applied" &&
      entry.stateRevisionBefore === attempt.stateRevision
  );
  if (!audit) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Attempt is not owned by an applied launch_review action.", partial) };
  }
  if (
    !plan.clarifiedSpec ||
    plan.clarifiedSpec.status !== "frozen" ||
    attempt.clarifiedSpecRevision !== plan.clarifiedSpec.revision
  ) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Review attempt clarified-spec ownership is stale.", partial) };
  }
  const found = findTaskInFeatureSprintMap(plan.sprintMap, attempt.taskId);
  const step = plan.steps.find((item) => item.id === attempt.stepId);
  if (!found || found.task.linkedStepId !== attempt.stepId || !step) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Attempt-owned task or step is missing or incompatible.", partial) };
  }
  if (!attempt.historyRunId) {
    return { ok: false, result: failure(input, "history_missing", "Review attempt has no exact linked history.", partial) };
  }
  const history = data.featureSprintRunnerRuns.find((item) => item.id === attempt.historyRunId);
  if (!history) {
    return { ok: false, result: failure(input, "history_missing", "Exact linked review history is missing.", partial) };
  }
  if (
    historyConflictsWithFeatureSprintExecutionAttempt(history, attempt) ||
    !historyMatches(history, attempt.result)
  ) {
    return { ok: false, result: failure(input, "history_incompatible", "Exact linked history conflicts with the review response.", partial) };
  }
  const parsedResult = parseStrict(attempt.result.outputText ?? "");
  if (!parsedResult.ok) {
    return { ok: false, result: failure(input, parsedResult.code, parsedResult.message, partial) };
  }
  const parsed = parsedResult.parsed;
  const classification = parsed.status as Exclude<HarnessFeatureSprintReviewStatus, "pending">;
  if (attempt.purpose === "rereview") {
    const handoff = step.reviewCycleHandoff;
    const correctionAttempt = attempt.correctionAttemptId
      ? getFeatureSprintExecutionAttempt(data, attempt.correctionAttemptId)
      : undefined;
    if (
      !attempt.correctionCycle ||
      !attempt.priorReviewAttemptId ||
      !attempt.correctionAttemptId ||
      !attempt.reviewCycleHandoffId ||
      !handoff ||
      (found.task.correctionAttempt ?? step.correctionAttempt ?? 0) !==
        attempt.correctionCycle ||
      handoff.reviewAttemptId !== attempt.priorReviewAttemptId ||
      handoff.handoffId !== attempt.reviewCycleHandoffId ||
      handoff.correctionCycle !== attempt.correctionCycle ||
      step.implementationProof?.sourceAttemptId !== attempt.correctionAttemptId ||
      !correctionAttempt ||
      correctionAttempt.purpose !== "correction" ||
      correctionAttempt.correctionCycle !== attempt.correctionCycle ||
      correctionAttempt.priorReviewAttemptId !== attempt.priorReviewAttemptId ||
      correctionAttempt.reviewCycleHandoffId !== attempt.reviewCycleHandoffId
    ) {
      return {
        ok: false,
        result: failure(
          input,
          "ownership_mismatch",
          "Rereview attempt does not match the exact correction-cycle lineage.",
          { ...partial, classification }
        )
      };
    }
    if (
      parsed.correctionCycle !== attempt.correctionCycle ||
      parsed.priorReviewAttemptId !== attempt.priorReviewAttemptId ||
      parsed.correctionAttemptId !== attempt.correctionAttemptId ||
      parsed.reviewCycleHandoffId !== attempt.reviewCycleHandoffId
    ) {
      return {
        ok: false,
        result: failure(
          input,
          "ownership_mismatch",
          "Structured rereview verdict does not match exact correction ownership.",
          { ...partial, classification }
        )
      };
    }
  } else if (
    parsed.correctionCycle !== undefined ||
    parsed.priorReviewAttemptId !== undefined ||
    parsed.correctionAttemptId !== undefined ||
    parsed.reviewCycleHandoffId !== undefined
  ) {
    return {
      ok: false,
      result: failure(
        input,
        "ownership_mismatch",
        "Initial review verdict unexpectedly claims correction-cycle ownership.",
        { ...partial, classification }
      )
    };
  }
  const owned =
    parsed.attemptId === attempt.attemptId &&
    parsed.planId === plan.id &&
    parsed.taskId === attempt.taskId &&
    parsed.stepId === attempt.stepId &&
    parsed.clarifiedSpecRevision === plan.clarifiedSpec.revision;
  if (!owned) {
    return {
      ok: false,
      result: failure(input, "ownership_mismatch", "Structured verdict ownership does not exactly match the durable review attempt.", {
        ...partial,
        classification
      })
    };
  }
  const context = attempt.result.executionContext;
  if (
    context &&
    (context.planId !== plan.id ||
      context.taskId !== attempt.taskId ||
      context.stepId !== attempt.stepId ||
      context.phase !== "review")
  ) {
    return { ok: false, result: failure(input, "ownership_mismatch", "Runner execution context conflicts with review ownership.", { ...partial, classification }) };
  }

  const verdictMatches =
    step.importedReviewAttemptId === attempt.attemptId &&
    step.reviewStatus === classification &&
    step.reviewVerdict === expectedVerdict(parsed);
  // A durable review response is staged in reviewVerdict before import; only an
  // imported status/owner constitutes an existing authoritative verdict.
  if (step.reviewStatus || step.importedReviewAttemptId) {
    if (!verdictMatches) {
      return { ok: false, result: failure(input, "conflicting_existing_verdict", "A different review verdict or owner already exists on this step.", { ...partial, classification }) };
    }
    return {
      ok: true,
      prepared: {
        kind:
          attempt.status === "reconciled" && Boolean(history.importedAt)
            ? "already_ingested"
            : "finish_only",
        plan,
        attempt,
        step,
        history,
        parsed,
        classification,
        artifact: {
          type: "review_verdict",
          planId: plan.id,
          taskId: attempt.taskId,
          stepId: attempt.stepId,
          frozenSpecRevision: plan.clarifiedSpec.revision,
          text: attempt.result.outputText!,
          reviewAttemptId: attempt.attemptId
        }
      }
    };
  }
  if (attempt.status === "reconciled") {
    return { ok: false, result: failure(input, "conflicting_existing_verdict", "Reconciled review attempt has no equivalent imported verdict.", { ...partial, classification }) };
  }
  const next = getNextFeatureSprintLegalAction(data, plan.id, new Date(timestamp));
  if (!("action" in next) || next.action !== "import_review_verdict") {
    return { ok: false, result: failure(input, "stale_action", "Kernel does not currently authorize review verdict import.", { ...partial, classification }) };
  }
  if (
    (input.expectedActionId && input.expectedActionId !== next.actionId) ||
    (input.expectedStateRevision !== undefined &&
      input.expectedStateRevision !== next.stateRevision)
  ) {
    return { ok: false, result: failure(input, "stale_action", "Expected review-import action identity is stale.", { ...partial, classification }) };
  }
  return {
    ok: true,
    prepared: {
      kind: "ready",
      plan,
      attempt,
      step,
      history,
      parsed,
      classification,
      artifact: {
        type: "review_verdict",
        planId: plan.id,
        taskId: attempt.taskId,
        stepId: attempt.stepId,
        frozenSpecRevision: plan.clarifiedSpec.revision,
        text: attempt.result.outputText!,
        reviewAttemptId: attempt.attemptId
      },
      next
    }
  };
}

function success(
  code: FeatureSprintReviewVerdictIngestionSuccess["code"],
  state: LifeHarnessData,
  prepared: Prepared,
  next: HarnessFeatureSprintNextLegalAction
): FeatureSprintReviewVerdictIngestionSuccess {
  const plan = state.featureSprintPlans.find((item) => item.id === prepared.plan.id)!;
  return {
    ok: true,
    code,
    planId: prepared.plan.id,
    attemptId: prepared.attempt.attemptId,
    taskId: prepared.attempt.taskId!,
    stepId: prepared.attempt.stepId!,
    historyRunId: prepared.history.id,
    classification: prepared.classification,
    verdictDurable: true,
    importedOwnerDurable: true,
    reconciliationDurable: true,
    historyImportDurable: true,
    stateRevision: resolvePlanStateRevision(plan),
    next,
    state
  };
}

export function createFeatureSprintReviewVerdictIngestion(
  options: CreateFeatureSprintReviewVerdictIngestionOptions
) {
  const now = options.now ?? (() => new Date());
  return {
    async ingest(
      input: FeatureSprintReviewVerdictIngestionInput
    ): Promise<FeatureSprintReviewVerdictIngestionResult> {
      const read = await options.state.read();
      if (!read.ok) return fromPort(input, read);
      const initial = prepare(read.state, input, now().toISOString());
      if (!initial.ok) return initial.result;
      if (initial.prepared.kind === "already_ingested") {
        const next = getNextFeatureSprintLegalAction(read.state, input.planId, now());
        if (!("action" in next)) {
          return failure(input, "verdict_build_failed", next.error);
        }
        return success("already_ingested", read.state, initial.prepared, next);
      }

      const mutation = await options.state.mutate((current) => {
        const timestamp = now().toISOString();
        const currentPrepared = prepare(current, input, timestamp);
        if (!currentPrepared.ok) {
          return {
            ok: false as const,
            code: currentPrepared.result.code,
            message: currentPrepared.result.message
          };
        }
        if (currentPrepared.prepared.kind === "already_ingested") {
          return {
            ok: false as const,
            code: "already_ingested",
            message: "Exact review verdict was ingested concurrently."
          };
        }
        let state = current;
        if (currentPrepared.prepared.kind === "ready") {
          const applied = applyFeatureSprintLegalAction(
            state,
            buildApplyInputFromPresentation(
              currentPrepared.prepared.next!,
              currentPrepared.prepared.artifact
            ),
            new Date(timestamp)
          );
          if (!applied.ok) {
            return {
              ok: false as const,
              code: applied.error === "stale_action" ? "stale_action" : "verdict_apply_failed",
              message: applied.error
            };
          }
          state = applied.state;
        }
        let reconciledState = state;
        if (currentPrepared.prepared.attempt.status !== "reconciled") {
          const reconciled = reconcileFeatureSprintExecutionAttempt(
            state,
            input.attemptId,
            timestamp
          );
          if (!reconciled.ok) {
            return { ok: false as const, code: "reconcile_failed", message: reconciled.error };
          }
          reconciledState = reconciled.state;
        }
        let markedState = reconciledState;
        if (!currentPrepared.prepared.history.importedAt) {
          const marked = markFeatureSprintRunnerRunImported(
            reconciledState,
            currentPrepared.prepared.history.id,
            timestamp
          );
          if (!marked.ok) {
            return { ok: false as const, code: "history_import_failed", message: marked.error };
          }
          markedState = marked.state;
        }
        const next = getNextFeatureSprintLegalAction(
          markedState,
          input.planId,
          new Date(timestamp)
        );
        if (!("action" in next)) {
          return { ok: false as const, code: "verdict_build_failed", message: next.error };
        }
        return {
          ok: true as const,
          state: markedState,
          value: { prepared: currentPrepared.prepared, next }
        };
      });
      if (!mutation.ok) {
        if (
          mutation.code === "mutation_rejected" &&
          mutation.detailCode === "already_ingested"
        ) {
          const reread = await options.state.read();
          if (reread.ok) {
            const replay = prepare(reread.state, input, now().toISOString());
            if (replay.ok && replay.prepared.kind === "already_ingested") {
              const next = getNextFeatureSprintLegalAction(reread.state, input.planId, now());
              if ("action" in next) {
                return success("already_ingested", reread.state, replay.prepared, next);
              }
            }
          }
        }
        if (mutation.code !== "mutation_rejected") return fromPort(input, mutation);
        return failure(
          input,
          (mutation.detailCode as FeatureSprintReviewVerdictIngestionFailureCode) ??
            "persist_failed",
          mutation.message,
          {
            taskId: initial.prepared.attempt.taskId,
            stepId: initial.prepared.attempt.stepId,
            historyRunId: initial.prepared.attempt.historyRunId,
            classification: initial.prepared.classification,
            stateRevision: resolvePlanStateRevision(initial.prepared.plan)
          }
        );
      }
      options.audit?.("review_verdict_ingested", {
        planId: input.planId,
        attemptId: input.attemptId,
        classification: mutation.value.prepared.classification
      });
      return success(
        "verdict_ingested",
        mutation.state,
        mutation.value.prepared,
        mutation.value.next
      );
    }
  };
}
