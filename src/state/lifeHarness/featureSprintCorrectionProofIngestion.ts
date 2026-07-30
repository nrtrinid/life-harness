import {
  applyFeatureSprintLegalAction,
  type ImplementationProofArtifact
} from "../../core/featureSprintApplyLegalAction";
import {
  getFeatureSprintExecutionAttempt,
  historyConflictsWithFeatureSprintExecutionAttempt,
  reconcileFeatureSprintExecutionAttempt
} from "../../core/featureSprintExecutionAttempt";
import {
  buildImplementationProofFromSources,
  normalizeImplementationProofRecord
} from "../../core/featureSprintImplementationProof";
import { findTaskInFeatureSprintMap } from "../../core/featureSprintMap";
import { buildApplyInputFromPresentation } from "../../core/featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import { buildReviewCycleHandoffId } from "../../core/featureSprintReviewCycleHandoff";
import {
  capGitMetadataFields,
  hasStructuredFeatureSprintRunnerEnvelope,
  isImplementationProfile,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import { buildStoredOutputFields } from "../../core/featureSprintRunnerHistory";
import {
  normalizeWorkerOutputEvidenceRecord,
  parseFeatureSprintWorkerOutputEvidence
} from "../../core/featureSprintWorkerOutput";
import { getProjectForCard } from "../../core/projectRegistry";
import {
  resolvePlanStateRevision,
  type HarnessFeatureSprintNextLegalAction
} from "../../core/featureSprintTaskContract";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintRunnerRun,
  HarnessFeatureSprintStep,
  HarnessFeatureSprintStepImplementationProof
} from "../../core/types";
import type {
  FeatureSprintOrchestrationStatePort,
  FeatureSprintStatePortFailure
} from "./featureSprintOrchestrationStatePort";

export type FeatureSprintCorrectionProofIngestionFailureCode =
  | "state_unavailable"
  | "attempt_not_found"
  | "attempt_not_ready"
  | "attempt_failed"
  | "wrong_attempt_kind"
  | "handoff_missing"
  | "handoff_incompatible"
  | "cycle_mismatch"
  | "history_missing"
  | "history_incompatible"
  | "malformed_correction_result"
  | "insufficient_evidence"
  | "stale_action"
  | "proof_apply_failed"
  | "reconcile_failed"
  | "persist_failed";

export type FeatureSprintCorrectionProofIngestionInput = {
  planId: string;
  attemptId: string;
  expectedActionId?: string;
  expectedStateRevision?: number;
};

export type FeatureSprintCorrectionProofIngestionSuccess = {
  ok: true;
  code: "correction_proof_ingested" | "already_ingested";
  planId: string;
  attemptId: string;
  taskId: string;
  stepId: string;
  historyRunId: string;
  correctionCycle: number;
  proofDurable: true;
  reconciliationDurable: true;
  stateRevision: number;
  next: HarnessFeatureSprintNextLegalAction;
  state: LifeHarnessData;
};

export type FeatureSprintCorrectionProofIngestionFailure = {
  ok: false;
  code: FeatureSprintCorrectionProofIngestionFailureCode;
  message: string;
  planId: string;
  attemptId: string;
  taskId?: string;
  stepId?: string;
  historyRunId?: string;
  correctionCycle?: number;
  proofDurable: boolean;
  reconciliationDurable: boolean;
  stateRevision?: number;
  recoveryGuidance: string;
};

export type FeatureSprintCorrectionProofIngestionResult =
  | FeatureSprintCorrectionProofIngestionSuccess
  | FeatureSprintCorrectionProofIngestionFailure;

export type CreateFeatureSprintCorrectionProofIngestionOptions = {
  state: FeatureSprintOrchestrationStatePort;
  now?: () => Date;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
};

export type FeatureSprintCorrectionProofIngestion = {
  ingest(
    input: FeatureSprintCorrectionProofIngestionInput
  ): Promise<FeatureSprintCorrectionProofIngestionResult>;
};

type CorrectionResult = NonNullable<
  HarnessFeatureSprintStepImplementationProof["correctionEvidence"]
>;

type Prepared = {
  kind: "ready" | "already_ingested" | "reconcile_only";
  plan: HarnessFeatureSprintPlan;
  attempt: HarnessFeatureSprintExecutionAttempt;
  step: HarnessFeatureSprintStep;
  history: HarnessFeatureSprintRunnerRun;
  artifact: ImplementationProofArtifact;
  next?: HarnessFeatureSprintNextLegalAction;
};

function fail(
  input: FeatureSprintCorrectionProofIngestionInput,
  code: FeatureSprintCorrectionProofIngestionFailureCode,
  message: string,
  partial: Partial<FeatureSprintCorrectionProofIngestionFailure> = {}
): FeatureSprintCorrectionProofIngestionFailure {
  return {
    ok: false,
    code,
    message,
    planId: input.planId,
    attemptId: input.attemptId,
    taskId: partial.taskId,
    stepId: partial.stepId,
    historyRunId: partial.historyRunId,
    correctionCycle: partial.correctionCycle,
    proofDurable: partial.proofDurable ?? false,
    reconciliationDurable: partial.reconciliationDurable ?? false,
    stateRevision: partial.stateRevision,
    recoveryGuidance:
      partial.recoveryGuidance ??
      "Inspect the durable correction response, then use Save agent output and Normalize for review as the manual recovery path."
  };
}

function fromPort(
  input: FeatureSprintCorrectionProofIngestionInput,
  failure: FeatureSprintStatePortFailure
): FeatureSprintCorrectionProofIngestionFailure {
  const unavailable = failure.code === "session_not_loaded" || failure.code === "read_failed";
  return fail(input, unavailable ? "state_unavailable" : "persist_failed", failure.message);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)])
    );
  }
  return value;
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function cleanList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return undefined;
  }
  return [...new Set(value.map((item) => (item as string).trim()).filter(Boolean))];
}

function parseCorrectionResult(
  text: string
):
  | { ok: true; result: CorrectionResult }
  | { ok: false; code: "malformed_correction_result" | "insufficient_evidence"; message: string } {
  const blocks = [
    ...text.matchAll(/```feature-correction-result\s*([\s\S]*?)```/gi)
  ];
  if (blocks.length !== 1) {
    return {
      ok: false,
      code: "malformed_correction_result",
      message: "Automatic correction proof requires exactly one feature-correction-result fence."
    };
  }
  let record: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(blocks[0]![1]!.trim());
    record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    // handled below
  }
  if (!record) {
    return {
      ok: false,
      code: "malformed_correction_result",
      message: "The feature-correction-result fence is not valid JSON."
    };
  }
  const findingsAddressed = cleanList(record.findingsAddressed);
  const filesChanged = cleanList(record.filesChanged);
  const verificationCommands = cleanList(record.verificationCommands);
  const verificationResults = cleanList(record.verificationResults);
  const unresolvedFindings = cleanList(record.unresolvedFindings);
  const requiredStrings = [
    "attemptId",
    "planId",
    "taskId",
    "stepId",
    "priorReviewAttemptId",
    "reviewCycleHandoffId"
  ] as const;
  if (
    !findingsAddressed?.length ||
    !filesChanged?.length ||
    !verificationCommands?.length ||
    !verificationResults?.length ||
    !unresolvedFindings ||
    requiredStrings.some(
      (key) => typeof record[key] !== "string" || !(record[key] as string).trim()
    ) ||
    typeof record.clarifiedSpecRevision !== "number" ||
    !Number.isFinite(record.clarifiedSpecRevision) ||
    typeof record.correctionCycle !== "number" ||
    !Number.isFinite(record.correctionCycle)
  ) {
    return {
      ok: false,
      code: "insufficient_evidence",
      message: "Correction result is missing exact ownership or required structured evidence."
    };
  }
  return {
    ok: true,
    result: {
      findingsAddressed,
      filesChanged,
      verificationCommands,
      verificationResults,
      unresolvedFindings,
      correctionCycle: Math.floor(record.correctionCycle),
      attemptId: (record.attemptId as string).trim(),
      priorReviewAttemptId: (record.priorReviewAttemptId as string).trim(),
      reviewCycleHandoffId: (record.reviewCycleHandoffId as string).trim(),
      planId: (record.planId as string).trim(),
      taskId: (record.taskId as string).trim(),
      stepId: (record.stepId as string).trim(),
      clarifiedSpecRevision: Math.floor(record.clarifiedSpecRevision)
    }
  };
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
    history.diffStat === (metadata.diffStat?.trim() || undefined) &&
    history.gitStatus === (metadata.gitStatus?.trim() || undefined) &&
    equal(history.changedFiles ?? [], metadata.changedFiles ?? []) &&
    equal(history.verificationResults ?? [], metadata.verificationResults ?? [])
  );
}

function proofMatches(
  proof: HarnessFeatureSprintStepImplementationProof,
  artifact: ImplementationProofArtifact
): boolean {
  const normalized = normalizeImplementationProofRecord(proof);
  return Boolean(
    normalized &&
      normalized.sourceAttemptId === artifact.sourceAttemptId &&
      normalized.sourceRunnerRunId === artifact.sourceRunnerRunId &&
      normalized.frozenSpecRevision === artifact.frozenSpecRevision &&
      normalized.rawOutput === artifact.rawOutput &&
      normalized.verificationResult === artifact.verificationResult &&
      equal(normalized.filesChanged, artifact.changedFiles) &&
      equal(normalized.testsRun, artifact.testsRun ?? []) &&
      equal(normalized.behaviorChanged, artifact.behaviorChanged ?? []) &&
      equal(normalized.testsNotRun, artifact.testsNotRun ?? []) &&
      equal(normalized.knownRisks, artifact.knownRisks ?? []) &&
      equal(normalized.suggestedReviewFocus, artifact.suggestedReviewFocus ?? []) &&
      equal(normalized.runnerEvidence, artifact.runnerEvidence) &&
      equal(
        normalized.workerOutputEvidence,
        artifact.workerOutputEvidence
          ? normalizeWorkerOutputEvidenceRecord(artifact.workerOutputEvidence)
          : undefined
      ) &&
      equal(normalized.correctionEvidence, artifact.correctionEvidence)
  );
}

function prepare(
  data: LifeHarnessData,
  input: FeatureSprintCorrectionProofIngestionInput,
  timestamp: string
): { ok: true; prepared: Prepared } | { ok: false; failure: FeatureSprintCorrectionProofIngestionFailure } {
  const plan = data.featureSprintPlans.find((item) => item.id === input.planId);
  const attempt = getFeatureSprintExecutionAttempt(data, input.attemptId);
  const revision = plan ? resolvePlanStateRevision(plan) : undefined;
  if (!attempt) {
    return { ok: false, failure: fail(input, "attempt_not_found", "Correction attempt not found.", { stateRevision: revision }) };
  }
  const partial = {
    taskId: attempt.taskId,
    stepId: attempt.stepId,
    historyRunId: attempt.historyRunId,
    correctionCycle: attempt.correctionCycle,
    stateRevision: revision
  };
  if (!plan || attempt.planId !== plan.id) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Attempt does not belong to the requested plan.", partial) };
  }
  if (!isImplementationProfile(attempt.profile) || attempt.purpose !== "correction") {
    return { ok: false, failure: fail(input, "wrong_attempt_kind", "Only exact correction attempts can supply correction proof.", partial) };
  }
  if (attempt.status === "failed" || attempt.result?.ok === false) {
    return { ok: false, failure: fail(input, "attempt_failed", "Failed correction attempts cannot supply proof.", partial) };
  }
  if (
    (attempt.status !== "response_received" && attempt.status !== "reconciled") ||
    !attempt.result?.ok ||
    !hasStructuredFeatureSprintRunnerEnvelope(attempt.result)
  ) {
    return { ok: false, failure: fail(input, "attempt_not_ready", "Correction attempt has no successful durable response.", partial) };
  }
  if (
    attempt.phase !== "implement" ||
    !attempt.taskId ||
    !attempt.stepId ||
    !attempt.correctionCycle ||
    !attempt.priorReviewAttemptId ||
    !attempt.reviewCycleHandoffId ||
    attempt.result.profile !== attempt.profile ||
    (attempt.cardId && attempt.cardId !== plan.cardId)
  ) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Correction attempt ownership is incomplete.", partial) };
  }
  const task = findTaskInFeatureSprintMap(plan.sprintMap, attempt.taskId)?.task;
  const step = plan.steps.find((item) => item.id === attempt.stepId);
  if (!task || task.linkedStepId !== attempt.stepId || !step) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Correction task/step ownership is incompatible.", partial) };
  }
  if ((task.correctionAttempt ?? step.correctionAttempt ?? 0) !== attempt.correctionCycle) {
    return { ok: false, failure: fail(input, "cycle_mismatch", "Current correction cycle does not match the exact attempt.", partial) };
  }
  const handoff = step.reviewCycleHandoff;
  if (!handoff) {
    return { ok: false, failure: fail(input, "handoff_missing", "Persisted review-cycle handoff is missing.", partial) };
  }
  const expectedHandoffId =
    handoff.handoffId ??
    buildReviewCycleHandoffId({
      planId: handoff.planId,
      taskId: handoff.taskId,
      stepId: handoff.stepId,
      clarifiedSpecRevision: handoff.clarifiedSpecRevision,
      reviewAttemptId: handoff.reviewAttemptId,
      correctionCycle: attempt.correctionCycle
    });
  if (
    handoff.planId !== plan.id ||
    handoff.taskId !== task.id ||
    handoff.stepId !== step.id ||
    handoff.clarifiedSpecRevision !== plan.clarifiedSpec?.revision ||
    handoff.reviewAttemptId !== attempt.priorReviewAttemptId ||
    expectedHandoffId !== attempt.reviewCycleHandoffId ||
    (handoff.correctionCycle !== undefined &&
      handoff.correctionCycle !== attempt.correctionCycle)
  ) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Persisted handoff does not match exact correction ownership.", partial) };
  }
  const launchAudit = plan.actionAuditLog?.find(
    (entry) =>
      entry.actionId === attempt.actionId &&
      entry.action === "launch_correction" &&
      entry.result === "applied" &&
      entry.stateRevisionBefore === attempt.stateRevision
  );
  if (
    !launchAudit ||
    !plan.clarifiedSpec ||
    plan.clarifiedSpec.status !== "frozen" ||
    attempt.clarifiedSpecRevision !== plan.clarifiedSpec.revision
  ) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Correction launch/spec ownership is incompatible.", partial) };
  }
  if (!attempt.historyRunId) {
    return { ok: false, failure: fail(input, "history_missing", "Correction attempt has no exact linked history.", partial) };
  }
  const history = data.featureSprintRunnerRuns.find((item) => item.id === attempt.historyRunId);
  if (!history) {
    return { ok: false, failure: fail(input, "history_missing", "Exact correction history is missing.", partial) };
  }
  if (
    historyConflictsWithFeatureSprintExecutionAttempt(history, attempt) ||
    !historyMatches(history, attempt.result)
  ) {
    return { ok: false, failure: fail(input, "history_incompatible", "Exact correction history conflicts with the durable response.", partial) };
  }
  const context = attempt.result.executionContext;
  if (
    context &&
    (context.planId !== plan.id ||
      context.taskId !== attempt.taskId ||
      context.stepId !== attempt.stepId ||
      context.phase !== "implement")
  ) {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Runner context conflicts with correction ownership.", partial) };
  }
  const parsed = parseCorrectionResult(attempt.result.outputText ?? "");
  if (!parsed.ok) {
    return { ok: false, failure: fail(input, parsed.code, parsed.message, partial) };
  }
  const evidence = parsed.result;
  if (
    evidence.attemptId !== attempt.attemptId ||
    evidence.planId !== plan.id ||
    evidence.taskId !== attempt.taskId ||
    evidence.stepId !== attempt.stepId ||
    evidence.clarifiedSpecRevision !== attempt.clarifiedSpecRevision ||
    evidence.correctionCycle !== attempt.correctionCycle ||
    evidence.priorReviewAttemptId !== attempt.priorReviewAttemptId ||
    evidence.reviewCycleHandoffId !== attempt.reviewCycleHandoffId
  ) {
    return { ok: false, failure: fail(input, "cycle_mismatch", "Structured correction evidence ownership does not match the exact attempt.", partial) };
  }
  const responseFiles = (attempt.result.changedFiles ?? []).map((item) => item.trim()).filter(Boolean);
  const verificationResults = attempt.result.verificationResults ?? [];
  if (
    responseFiles.length === 0 ||
    verificationResults.length === 0 ||
    !equal([...responseFiles].sort(), [...evidence.filesChanged].sort()) ||
    evidence.verificationCommands.some(
      (command) => !verificationResults.some((result) => result.command === command)
    )
  ) {
    return { ok: false, failure: fail(input, "insufficient_evidence", "Correction evidence does not match durable changed-file/verification metadata.", partial) };
  }
  const project = getProjectForCard(data, plan.cardId);
  const proofTimestamp = step.implementationProof?.createdAt ?? timestamp;
  const passedCommands = verificationResults
    .filter((result) => result.status === "passed")
    .map((result) => result.command);
  const workerOutputEvidence = parseFeatureSprintWorkerOutputEvidence(
    attempt.result.outputText!,
    {
      source: "runner",
      fallbackChangedFiles: responseFiles,
      fallbackVerificationCommands: passedCommands,
      now: new Date(proofTimestamp)
    }
  );
  const proof = buildImplementationProofFromSources({
    rawOutput: attempt.result.outputText!,
    step,
    projectVerificationCommands: project?.verificationCommands ?? [],
    matchingRun: history,
    timestamp: proofTimestamp,
    workerOutputEvidence
  });
  const artifact: ImplementationProofArtifact = {
    type: "implementation_proof",
    planId: plan.id,
    taskId: task.id,
    stepId: step.id,
    frozenSpecRevision: plan.clarifiedSpec.revision,
    changedFiles: proof.filesChanged,
    rawOutput: proof.rawOutput,
    verificationResult: proof.verificationResult,
    testsRun: proof.testsRun,
    knownRisks: proof.knownRisks,
    behaviorChanged: proof.behaviorChanged,
    testsNotRun: proof.testsNotRun,
    suggestedReviewFocus: proof.suggestedReviewFocus,
    sourceAttemptId: attempt.attemptId,
    sourceRunnerRunId: history.id,
    runnerEvidence: proof.runnerEvidence,
    workerOutputEvidence: proof.workerOutputEvidence,
    correctionEvidence: evidence
  };
  if (step.implementationProof) {
    if (!proofMatches(step.implementationProof, artifact)) {
      return { ok: false, failure: fail(input, "handoff_incompatible", "A different correction proof already owns this cycle.", partial) };
    }
    return {
      ok: true,
      prepared: {
        kind: attempt.status === "reconciled" ? "already_ingested" : "reconcile_only",
        plan,
        attempt,
        step,
        history,
        artifact
      }
    };
  }
  if (attempt.status === "reconciled") {
    return { ok: false, failure: fail(input, "handoff_incompatible", "Reconciled correction attempt has no equivalent proof.", partial) };
  }
  const next = getNextFeatureSprintLegalAction(data, plan.id, new Date(timestamp));
  if (!("action" in next) || next.action !== "save_correction_proof") {
    return { ok: false, failure: fail(input, "stale_action", "Kernel does not authorize save_correction_proof.", partial) };
  }
  if (
    (input.expectedActionId && input.expectedActionId !== next.actionId) ||
    (input.expectedStateRevision !== undefined &&
      input.expectedStateRevision !== next.stateRevision)
  ) {
    return { ok: false, failure: fail(input, "stale_action", "Expected correction-proof action is stale.", partial) };
  }
  return { ok: true, prepared: { kind: "ready", plan, attempt, step, history, artifact, next } };
}

function success(
  code: FeatureSprintCorrectionProofIngestionSuccess["code"],
  state: LifeHarnessData,
  prepared: Prepared,
  next: HarnessFeatureSprintNextLegalAction
): FeatureSprintCorrectionProofIngestionSuccess {
  const plan = state.featureSprintPlans.find((item) => item.id === prepared.plan.id)!;
  return {
    ok: true,
    code,
    planId: prepared.plan.id,
    attemptId: prepared.attempt.attemptId,
    taskId: prepared.attempt.taskId!,
    stepId: prepared.attempt.stepId!,
    historyRunId: prepared.history.id,
    correctionCycle: prepared.attempt.correctionCycle!,
    proofDurable: true,
    reconciliationDurable: true,
    stateRevision: resolvePlanStateRevision(plan),
    next,
    state
  };
}

export function createFeatureSprintCorrectionProofIngestion(
  options: CreateFeatureSprintCorrectionProofIngestionOptions
): FeatureSprintCorrectionProofIngestion {
  const now = options.now ?? (() => new Date());
  return {
    async ingest(input) {
      const read = await options.state.read();
      if (!read.ok) return fromPort(input, read);
      const initial = prepare(read.state, input, now().toISOString());
      if (!initial.ok) return initial.failure;
      if (initial.prepared.kind === "already_ingested") {
        const next = getNextFeatureSprintLegalAction(read.state, input.planId, now());
        if (!("action" in next)) return fail(input, "proof_apply_failed", next.error);
        return success("already_ingested", read.state, initial.prepared, next);
      }
      const mutation = await options.state.mutate((current) => {
        const timestamp = now().toISOString();
        const prepared = prepare(current, input, timestamp);
        if (!prepared.ok) {
          return { ok: false as const, code: prepared.failure.code, message: prepared.failure.message };
        }
        if (prepared.prepared.kind === "already_ingested") {
          return { ok: false as const, code: "already_ingested", message: "Correction proof was ingested concurrently." };
        }
        let state = current;
        if (prepared.prepared.kind === "ready") {
          const applied = applyFeatureSprintLegalAction(
            state,
            buildApplyInputFromPresentation(prepared.prepared.next!, prepared.prepared.artifact),
            new Date(timestamp)
          );
          if (!applied.ok) {
            return {
              ok: false as const,
              code: applied.error === "stale_action" ? "stale_action" : "proof_apply_failed",
              message: applied.error
            };
          }
          state = applied.state;
        }
        const reconciled = reconcileFeatureSprintExecutionAttempt(
          state,
          input.attemptId,
          timestamp
        );
        if (!reconciled.ok) {
          return { ok: false as const, code: "reconcile_failed", message: reconciled.error };
        }
        const next = getNextFeatureSprintLegalAction(
          reconciled.state,
          input.planId,
          new Date(timestamp)
        );
        if (!("action" in next)) {
          return { ok: false as const, code: "proof_apply_failed", message: next.error };
        }
        return {
          ok: true as const,
          state: reconciled.state,
          value: { prepared: prepared.prepared, next }
        };
      });
      if (!mutation.ok) {
        if (mutation.code === "mutation_rejected" && mutation.detailCode === "already_ingested") {
          const reread = await options.state.read();
          if (reread.ok) {
            const replay = prepare(reread.state, input, now().toISOString());
            const next = getNextFeatureSprintLegalAction(reread.state, input.planId, now());
            if (replay.ok && replay.prepared.kind === "already_ingested" && "action" in next) {
              return success("already_ingested", reread.state, replay.prepared, next);
            }
          }
        }
        if (mutation.code !== "mutation_rejected") return fromPort(input, mutation);
        return fail(
          input,
          (mutation.detailCode as FeatureSprintCorrectionProofIngestionFailureCode) ??
            "persist_failed",
          mutation.message,
          {
            taskId: initial.prepared.attempt.taskId,
            stepId: initial.prepared.attempt.stepId,
            historyRunId: initial.prepared.attempt.historyRunId,
            correctionCycle: initial.prepared.attempt.correctionCycle,
            stateRevision: resolvePlanStateRevision(initial.prepared.plan)
          }
        );
      }
      options.audit?.("correction_proof_ingested", {
        planId: input.planId,
        attemptId: input.attemptId,
        correctionCycle: mutation.value.prepared.attempt.correctionCycle
      });
      return success(
        "correction_proof_ingested",
        mutation.state,
        mutation.value.prepared,
        mutation.value.next
      );
    }
  };
}
