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
  normalizeImplementationProofRecord,
  type BuildImplementationProofInput
} from "../../core/featureSprintImplementationProof";
import { buildApplyInputFromPresentation } from "../../core/featureSprintManualKernelBridge";
import { findTaskInFeatureSprintMap } from "../../core/featureSprintMap";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import {
  capGitMetadataFields,
  featureSprintWorkspaceBindingsEqual,
  hasStructuredFeatureSprintRunnerEnvelope,
  isImplementationProfile,
  type FeatureSprintRunnerResponse
} from "../../core/featureSprintRunner";
import { buildStoredOutputFields } from "../../core/featureSprintRunnerHistory";
import { parseFeatureSprintWorkerOutputEvidence } from "../../core/featureSprintWorkerOutput";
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

export type FeatureSprintImplementationProofIngestionFailureCode =
  | "state_unavailable"
  | "attempt_not_found"
  | "attempt_not_ready"
  | "attempt_failed"
  | "wrong_attempt_kind"
  | "ownership_mismatch"
  | "history_missing"
  | "history_incompatible"
  | "malformed_implementation_result"
  | "insufficient_evidence"
  | "stale_action"
  | "proof_build_failed"
  | "proof_apply_failed"
  | "reconcile_failed"
  | "persist_failed";

export type FeatureSprintImplementationProofIngestionInput = {
  planId: string;
  attemptId: string;
  expectedActionId?: string;
  expectedStateRevision?: number;
};

export type FeatureSprintImplementationProofIngestionSuccess = {
  ok: true;
  code: "proof_ingested" | "already_ingested";
  attemptId: string;
  planId: string;
  taskId: string;
  stepId: string;
  historyRunId: string;
  proofDurable: true;
  reconciliationDurable: true;
  stateRevision: number;
  next: HarnessFeatureSprintNextLegalAction;
  state: LifeHarnessData;
};

export type FeatureSprintImplementationProofIngestionFailure = {
  ok: false;
  code: FeatureSprintImplementationProofIngestionFailureCode;
  message: string;
  attemptId: string;
  planId: string;
  taskId?: string;
  stepId?: string;
  historyRunId?: string;
  proofDurable: boolean;
  reconciliationDurable: boolean;
  stateRevision?: number;
  recoveryGuidance: string;
};

export type FeatureSprintImplementationProofIngestionResult =
  | FeatureSprintImplementationProofIngestionSuccess
  | FeatureSprintImplementationProofIngestionFailure;

export type CreateFeatureSprintImplementationProofIngestionOptions = {
  state: FeatureSprintOrchestrationStatePort;
  now?: () => Date;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
};

export type FeatureSprintImplementationProofIngestion = {
  ingest(
    input: FeatureSprintImplementationProofIngestionInput
  ): Promise<FeatureSprintImplementationProofIngestionResult>;
};

type PreparedOwnedProof = {
  kind: "ready" | "already_ingested" | "reconcile_only";
  plan: HarnessFeatureSprintPlan;
  attempt: HarnessFeatureSprintExecutionAttempt;
  step: HarnessFeatureSprintStep;
  history: HarnessFeatureSprintRunnerRun;
  artifact: ImplementationProofArtifact;
  next?: HarnessFeatureSprintNextLegalAction;
};

type PrepareResult =
  | { ok: true; value: PreparedOwnedProof }
  | { ok: false; failure: FeatureSprintImplementationProofIngestionFailure };

function fail(
  input: FeatureSprintImplementationProofIngestionInput,
  code: FeatureSprintImplementationProofIngestionFailureCode,
  message: string,
  partial: Partial<FeatureSprintImplementationProofIngestionFailure> = {}
): FeatureSprintImplementationProofIngestionFailure {
  return {
    ok: false,
    code,
    message,
    attemptId: input.attemptId,
    planId: input.planId,
    taskId: partial.taskId,
    stepId: partial.stepId,
    historyRunId: partial.historyRunId,
    proofDurable: partial.proofDurable ?? false,
    reconciliationDurable: partial.reconciliationDurable ?? false,
    stateRevision: partial.stateRevision,
    recoveryGuidance:
      partial.recoveryGuidance ??
      "Inspect the durable attempt output, then use Save agent output and Normalize for review as the manual recovery path."
  };
}

function failureFromPort(
  input: FeatureSprintImplementationProofIngestionInput,
  failure: FeatureSprintStatePortFailure
): FeatureSprintImplementationProofIngestionFailure {
  const unavailable =
    failure.code === "session_not_loaded" || failure.code === "read_failed";
  return fail(
    input,
    unavailable ? "state_unavailable" : "persist_failed",
    failure.message,
    {
      recoveryGuidance: unavailable
        ? "Load authoritative Life Harness state before retrying ingestion."
        : "Reload authoritative state and retry. The atomic ingestion mutation was not persisted."
    }
  );
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalJson(item)])
    );
  }
  return value;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

function cleanOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Runner evidence is captured from git in the assigned workspace and must stay relative. */
function hasUnsafeWorkspaceEvidencePath(value: string): boolean {
  const normalized = value.trim().replace(/\\/g, "/");
  return (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  );
}

function historyMatchesExactResult(
  history: HarnessFeatureSprintRunnerRun,
  response: FeatureSprintRunnerResponse
): boolean {
  const storedOutput = buildStoredOutputFields(response.outputText);
  const metadata = capGitMetadataFields(response);
  return (
    history.status === "succeeded" &&
    history.profile === response.profile &&
    history.outputText === storedOutput.outputText &&
    history.completedAt === response.completedAt &&
    history.diffStat === cleanOptional(metadata.diffStat) &&
    history.gitStatus === cleanOptional(metadata.gitStatus) &&
    featureSprintWorkspaceBindingsEqual(history.workspaceBinding, response.workspaceBinding) &&
    jsonEqual(history.changedFiles ?? [], metadata.changedFiles ?? []) &&
    jsonEqual(history.verificationResults ?? [], metadata.verificationResults ?? [])
  );
}

function buildOwnedArtifact(input: {
  data: LifeHarnessData;
  plan: HarnessFeatureSprintPlan;
  attempt: HarnessFeatureSprintExecutionAttempt;
  step: HarnessFeatureSprintStep;
  history: HarnessFeatureSprintRunnerRun;
  response: FeatureSprintRunnerResponse;
  timestamp: string;
}): { ok: true; artifact: ImplementationProofArtifact } | { ok: false; code: "malformed_implementation_result" | "insufficient_evidence" | "proof_build_failed"; message: string } {
  const outputText = input.response.outputText?.trim();
  if (!outputText || !hasStructuredFeatureSprintRunnerEnvelope(input.response)) {
    return {
      ok: false,
      code: "malformed_implementation_result",
      message: "Automatic proof ingestion requires a structured durable runner response with output."
    };
  }
  const changedFiles = (input.response.changedFiles ?? []).map((item) => item.trim()).filter(Boolean);
  const verificationResults = input.response.verificationResults ?? [];
  if (changedFiles.length === 0 || verificationResults.length === 0) {
    return {
      ok: false,
      code: "insufficient_evidence",
      message: "Automatic proof ingestion requires exact changed-file and verification evidence."
    };
  }

  const project = getProjectForCard(input.data, input.plan.cardId);
  const passedCommands = verificationResults
    .filter((result) => result.status === "passed")
    .map((result) => result.command);
  const workerOutputEvidence = parseFeatureSprintWorkerOutputEvidence(outputText, {
    source: "runner",
    fallbackChangedFiles: changedFiles,
    fallbackVerificationCommands: passedCommands,
    now: new Date(input.timestamp)
  });
  const proofInput: BuildImplementationProofInput = {
    rawOutput: outputText,
    step: input.step,
    projectVerificationCommands: project?.verificationCommands ?? [],
    matchingRun: input.history,
    timestamp: input.timestamp,
    workerOutputEvidence
  };
  const proof = buildImplementationProofFromSources(proofInput);
  if (!proof.rawOutput || proof.filesChanged.length === 0) {
    return {
      ok: false,
      code: "proof_build_failed",
      message: "Owned runner evidence could not be converted into implementation proof."
    };
  }

  return {
    ok: true,
    artifact: {
      type: "implementation_proof",
      planId: input.plan.id,
      taskId: input.attempt.taskId!,
      stepId: input.attempt.stepId!,
      frozenSpecRevision: input.plan.clarifiedSpec!.revision,
      changedFiles: proof.filesChanged,
      rawOutput: proof.rawOutput,
      verificationResult: proof.verificationResult,
      testsRun: proof.testsRun,
      knownRisks: proof.knownRisks,
      behaviorChanged: proof.behaviorChanged,
      testsNotRun: proof.testsNotRun,
      suggestedReviewFocus: proof.suggestedReviewFocus,
      sourceAttemptId: input.attempt.attemptId,
      sourceRunnerRunId: input.history.id,
      runnerEvidence: proof.runnerEvidence,
      workerOutputEvidence: proof.workerOutputEvidence
    }
  };
}

function proofMatchesArtifact(
  proof: HarnessFeatureSprintStepImplementationProof,
  artifact: ImplementationProofArtifact
): boolean {
  const normalizedProof = normalizeImplementationProofRecord(proof)!;
  const normalizedArtifact = normalizeImplementationProofRecord({
    rawOutput: artifact.rawOutput,
    filesChanged: artifact.changedFiles,
    behaviorChanged: artifact.behaviorChanged ?? [],
    testsRun: artifact.testsRun ?? [],
    testsNotRun: artifact.testsNotRun ?? [],
    verificationResult: artifact.verificationResult,
    knownRisks: artifact.knownRisks ?? [],
    suggestedReviewFocus: artifact.suggestedReviewFocus ?? [],
    sourceAttemptId: artifact.sourceAttemptId,
    sourceRunnerRunId: artifact.sourceRunnerRunId,
    runnerEvidence: artifact.runnerEvidence,
    workerOutputEvidence: artifact.workerOutputEvidence,
    frozenSpecRevision: artifact.frozenSpecRevision,
    createdAt: proof.createdAt,
    updatedAt: proof.updatedAt
  })!;
  return (
    normalizedProof.sourceAttemptId === normalizedArtifact.sourceAttemptId &&
    normalizedProof.sourceRunnerRunId === normalizedArtifact.sourceRunnerRunId &&
    normalizedProof.frozenSpecRevision === normalizedArtifact.frozenSpecRevision &&
    normalizedProof.rawOutput === normalizedArtifact.rawOutput &&
    normalizedProof.verificationResult === normalizedArtifact.verificationResult &&
    jsonEqual(normalizedProof.filesChanged, normalizedArtifact.filesChanged) &&
    jsonEqual(normalizedProof.testsRun, normalizedArtifact.testsRun) &&
    jsonEqual(normalizedProof.knownRisks, normalizedArtifact.knownRisks) &&
    jsonEqual(normalizedProof.behaviorChanged, normalizedArtifact.behaviorChanged) &&
    jsonEqual(normalizedProof.testsNotRun, normalizedArtifact.testsNotRun) &&
    jsonEqual(
      normalizedProof.suggestedReviewFocus,
      normalizedArtifact.suggestedReviewFocus
    ) &&
    jsonEqual(normalizedProof.runnerEvidence, normalizedArtifact.runnerEvidence) &&
    jsonEqual(
      normalizedProof.workerOutputEvidence,
      normalizedArtifact.workerOutputEvidence
    )
  );
}

function prepareOwnedProof(
  data: LifeHarnessData,
  input: FeatureSprintImplementationProofIngestionInput,
  timestamp: string
): PrepareResult {
  const plan = data.featureSprintPlans.find((item) => item.id === input.planId);
  const attempt = getFeatureSprintExecutionAttempt(data, input.attemptId);
  const revision = plan ? resolvePlanStateRevision(plan) : undefined;
  if (!attempt) {
    return { ok: false, failure: fail(input, "attempt_not_found", "Execution attempt not found.", { stateRevision: revision }) };
  }
  if (attempt.planId !== input.planId || !plan) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt does not belong to the requested plan.", { stateRevision: revision }) };
  }
  const partial = {
    taskId: attempt.taskId,
    stepId: attempt.stepId,
    historyRunId: attempt.historyRunId,
    stateRevision: revision
  };
  if (!isImplementationProfile(attempt.profile)) {
    return { ok: false, failure: fail(input, "wrong_attempt_kind", "Only implementation attempts can supply implementation proof.", partial) };
  }
  if (attempt.status === "failed" || attempt.result?.ok === false) {
    return { ok: false, failure: fail(input, "attempt_failed", "Failed implementation attempts cannot supply authoritative proof.", partial) };
  }
  if (attempt.status !== "response_received" && attempt.status !== "reconciled") {
    return { ok: false, failure: fail(input, "attempt_not_ready", `Attempt status ${attempt.status} is not ready for proof ingestion.`, partial) };
  }
  if (!attempt.result?.ok) {
    return { ok: false, failure: fail(input, "attempt_not_ready", "Attempt has no successful persisted runner response.", partial) };
  }
  if (
    attempt.phase !== "implement" ||
    !attempt.taskId ||
    !attempt.stepId ||
    attempt.result.profile !== attempt.profile ||
    (attempt.cardId && attempt.cardId !== plan.cardId)
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt implementation ownership is incomplete or incompatible.", partial) };
  }
  if (!attempt.workspaceBinding) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Implementation attempt has no durable workspace binding.", partial) };
  }
  if (
    !featureSprintWorkspaceBindingsEqual(attempt.workspaceBinding, attempt.result.workspaceBinding) ||
    attempt.result.worktreePath !== attempt.workspaceBinding.worktreePath ||
    attempt.result.branchName !== attempt.workspaceBinding.branchName
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Runner response workspace identity conflicts with the durable attempt.", partial) };
  }
  if ((attempt.result.changedFiles ?? []).some(hasUnsafeWorkspaceEvidencePath)) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Runner changed-file evidence must be relative to the assigned workspace.", partial) };
  }
  const launchAudit = plan.actionAuditLog?.find(
    (entry) =>
      entry.actionId === attempt.actionId &&
      entry.action === "launch_implementation" &&
      entry.result === "applied"
  );
  if (!launchAudit || launchAudit.stateRevisionBefore !== attempt.stateRevision) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt action identity is not an applied launch_implementation action.", partial) };
  }
  if (
    !plan.clarifiedSpec ||
    plan.clarifiedSpec.status !== "frozen" ||
    attempt.clarifiedSpecRevision !== plan.clarifiedSpec.revision
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt clarified-spec ownership no longer matches the frozen plan.", partial) };
  }
  const found = findTaskInFeatureSprintMap(plan.sprintMap, attempt.taskId);
  if (
    !found ||
    found.task.linkedStepId !== attempt.stepId ||
    (found.task.correctionAttempt ?? 0) > 0
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt task/step ownership is missing, incompatible, or belongs to correction work.", partial) };
  }
  const step = plan.steps.find((item) => item.id === attempt.stepId);
  if (!step) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Attempt-owned implementation step no longer exists.", partial) };
  }
  if (!attempt.historyRunId) {
    return { ok: false, failure: fail(input, "history_missing", "Attempt has no exact linked runner-history row.", partial) };
  }
  const history = data.featureSprintRunnerRuns.find((run) => run.id === attempt.historyRunId);
  if (!history) {
    return { ok: false, failure: fail(input, "history_missing", "Exact linked runner-history row is missing.", partial) };
  }
  if (
    historyConflictsWithFeatureSprintExecutionAttempt(history, attempt) ||
    !featureSprintWorkspaceBindingsEqual(history.workspaceBinding, attempt.workspaceBinding) ||
    !historyMatchesExactResult(history, attempt.result)
  ) {
    return { ok: false, failure: fail(input, "history_incompatible", "Linked runner history is incompatible with the exact attempt result.", partial) };
  }
  if (
    attempt.runnerRunId &&
    attempt.result.runId &&
    attempt.runnerRunId !== attempt.result.runId
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Runner result identity conflicts with the durable attempt.", partial) };
  }
  const context = attempt.result.executionContext;
  if (
    context &&
    (context.planId !== attempt.planId ||
      (context.stepId && context.stepId !== attempt.stepId) ||
      (context.taskId && context.taskId !== attempt.taskId) ||
      (context.phase && context.phase !== "implement"))
  ) {
    return { ok: false, failure: fail(input, "ownership_mismatch", "Runner result execution context conflicts with the attempt.", partial) };
  }

  const built = buildOwnedArtifact({
    data,
    plan,
    attempt,
    step,
    history,
    response: attempt.result,
    timestamp: step.implementationProof?.createdAt ?? timestamp
  });
  if (!built.ok) {
    return { ok: false, failure: fail(input, built.code, built.message, partial) };
  }

  if (step.implementationProof) {
    if (!proofMatchesArtifact(step.implementationProof, built.artifact)) {
      return { ok: false, failure: fail(input, "ownership_mismatch", "A different or conflicting implementation proof already owns this step.", partial) };
    }
    return {
      ok: true,
      value: {
        kind: attempt.status === "reconciled" ? "already_ingested" : "reconcile_only",
        plan,
        attempt,
        step,
        history,
        artifact: built.artifact
      }
    };
  }
  if (attempt.status === "reconciled") {
    return { ok: false, failure: fail(input, "attempt_not_ready", "Reconciled attempt has no equivalent durable proof.", partial) };
  }

  const next = getNextFeatureSprintLegalAction(data, plan.id, new Date(timestamp));
  if (!("action" in next) || next.action !== "save_implementation_proof") {
    return {
      ok: false,
      failure: fail(
        input,
        "stale_action",
        "Kernel does not currently authorize save_implementation_proof for this exact attempt.",
        partial
      )
    };
  }
  if (
    (input.expectedActionId && input.expectedActionId !== next.actionId) ||
    (input.expectedStateRevision !== undefined &&
      input.expectedStateRevision !== next.stateRevision)
  ) {
    return { ok: false, failure: fail(input, "stale_action", "Expected proof action identity is stale.", partial) };
  }

  return {
    ok: true,
    value: { kind: "ready", plan, attempt, step, history, artifact: built.artifact, next }
  };
}

function successFrom(
  code: FeatureSprintImplementationProofIngestionSuccess["code"],
  state: LifeHarnessData,
  prepared: PreparedOwnedProof,
  next: HarnessFeatureSprintNextLegalAction
): FeatureSprintImplementationProofIngestionSuccess {
  const plan = state.featureSprintPlans.find((item) => item.id === prepared.plan.id)!;
  return {
    ok: true,
    code,
    attemptId: prepared.attempt.attemptId,
    planId: prepared.plan.id,
    taskId: prepared.attempt.taskId!,
    stepId: prepared.attempt.stepId!,
    historyRunId: prepared.history.id,
    proofDurable: true,
    reconciliationDurable: true,
    stateRevision: resolvePlanStateRevision(plan),
    next,
    state
  };
}

export function createFeatureSprintImplementationProofIngestion(
  options: CreateFeatureSprintImplementationProofIngestionOptions
): FeatureSprintImplementationProofIngestion {
  const resolveNow = options.now ?? (() => new Date());

  return {
    async ingest(input) {
      const read = await options.state.read();
      if (!read.ok) {
        return failureFromPort(input, read);
      }
      const initialTimestamp = resolveNow().toISOString();
      const initial = prepareOwnedProof(read.state, input, initialTimestamp);
      if (!initial.ok) {
        return initial.failure;
      }
      if (initial.value.kind === "already_ingested") {
        const next = getNextFeatureSprintLegalAction(
          read.state,
          input.planId,
          new Date(initialTimestamp)
        );
        if (!("action" in next)) {
          return fail(input, "proof_build_failed", next.error);
        }
        return successFrom("already_ingested", read.state, initial.value, next);
      }

      const mutation = await options.state.mutate((current) => {
        const timestamp = resolveNow().toISOString();
        const prepared = prepareOwnedProof(current, input, timestamp);
        if (!prepared.ok) {
          return {
            ok: false as const,
            code: prepared.failure.code,
            message: prepared.failure.message
          };
        }
        if (prepared.value.kind === "already_ingested") {
          return {
            ok: false as const,
            code: "already_ingested",
            message: "Exact attempt proof was ingested concurrently."
          };
        }

        let nextState = current;
        if (prepared.value.kind === "ready") {
          const applied = applyFeatureSprintLegalAction(
            current,
            buildApplyInputFromPresentation(prepared.value.next!, prepared.value.artifact),
            new Date(timestamp)
          );
          if (!applied.ok) {
            return {
              ok: false as const,
              code: applied.error === "stale_action" ? "stale_action" : "proof_apply_failed",
              message: applied.error
            };
          }
          nextState = applied.state;
        }

        const reconciled = reconcileFeatureSprintExecutionAttempt(
          nextState,
          input.attemptId,
          timestamp
        );
        if (!reconciled.ok) {
          return {
            ok: false as const,
            code: "reconcile_failed",
            message: reconciled.error
          };
        }
        const next = getNextFeatureSprintLegalAction(
          reconciled.state,
          input.planId,
          new Date(timestamp)
        );
        if (!("action" in next)) {
          return {
            ok: false as const,
            code: "proof_build_failed",
            message: next.error
          };
        }
        return {
          ok: true as const,
          state: reconciled.state,
          value: { prepared: prepared.value, next }
        };
      });

      if (!mutation.ok) {
        if (
          mutation.code === "mutation_rejected" &&
          mutation.detailCode === "already_ingested"
        ) {
          const reread = await options.state.read();
          if (reread.ok) {
            const timestamp = resolveNow().toISOString();
            const replay = prepareOwnedProof(reread.state, input, timestamp);
            if (replay.ok && replay.value.kind === "already_ingested") {
              const next = getNextFeatureSprintLegalAction(
                reread.state,
                input.planId,
                new Date(timestamp)
              );
              if ("action" in next) {
                return successFrom("already_ingested", reread.state, replay.value, next);
              }
            }
          }
        }
        if (mutation.code !== "mutation_rejected") {
          return failureFromPort(input, mutation);
        }
        const code = mutation.detailCode as FeatureSprintImplementationProofIngestionFailureCode | undefined;
        return fail(
          input,
          code ?? "persist_failed",
          mutation.message,
          {
            taskId: initial.value.attempt.taskId,
            stepId: initial.value.attempt.stepId,
            historyRunId: initial.value.attempt.historyRunId,
            stateRevision: resolvePlanStateRevision(initial.value.plan),
            recoveryGuidance:
              "The atomic proof/reconciliation mutation was rejected; durable attempt output remains available for the manual Save/Normalize fallback."
          }
        );
      }

      options.audit?.("implementation_proof_ingested", {
        planId: input.planId,
        attemptId: input.attemptId,
        taskId: mutation.value.prepared.attempt.taskId,
        stepId: mutation.value.prepared.attempt.stepId
      });
      return successFrom(
        "proof_ingested",
        mutation.state,
        mutation.value.prepared,
        mutation.value.next
      );
    }
  };
}
