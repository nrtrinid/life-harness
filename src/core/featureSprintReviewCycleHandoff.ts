import { findTaskInFeatureSprintMap } from "./featureSprintMap";
import {
  getFeatureSprintExecutionAttempt,
  listFeatureSprintExecutionAttempts
} from "./featureSprintExecutionAttempt";
import {
  parseFeatureReviewVerdictBlock,
  type FeaturePacketBuildResult
} from "./featureSprintOrchestrator";
import { isImplementationProfile, isReviewProfile } from "./featureSprintRunner";
import { resolvePlanStateRevision } from "./featureSprintTaskContract";
import type { LifeHarnessData } from "./lifeHarnessData";
import type {
  HarnessFeatureSprintExecutionAttempt,
  HarnessFeatureSprintPlan,
  HarnessFeatureSprintReviewCycleHandoff,
  HarnessFeatureSprintReviewCycleHandoffParsedFindings,
  HarnessFeatureSprintStep,
  HarnessFeatureSprintTask
} from "./types";

export const REVIEW_CYCLE_HANDOFF_PARSER_VERSION = "feature-review-verdict/v1";

export function buildReviewCycleHandoffId(input: {
  planId: string;
  taskId: string;
  stepId: string;
  clarifiedSpecRevision: number;
  reviewAttemptId: string;
  correctionCycle: number;
}): string {
  return [
    "review_cycle",
    input.planId,
    input.taskId,
    input.stepId,
    input.clarifiedSpecRevision,
    input.reviewAttemptId,
    input.correctionCycle
  ].join(":");
}

const HANDOFF_REVIEW_ATTEMPT_STATUSES = new Set([
  "response_received",
  "reconciled"
]);

export type CanonicalCorrectionAttemptResult =
  | { ok: true; attempt: number }
  | { ok: false; error: string };

/**
 * Sprint Map task owns correctionAttempt. Disagreement with the linked step is corruption.
 */
export function getCanonicalCorrectionAttempt(
  task: Pick<HarnessFeatureSprintTask, "correctionAttempt"> | undefined,
  step: Pick<HarnessFeatureSprintStep, "correctionAttempt"> | undefined
): CanonicalCorrectionAttemptResult {
  const taskValue = task?.correctionAttempt;
  const stepValue = step?.correctionAttempt;
  const taskDefined = taskValue !== undefined && Number.isFinite(taskValue);
  const stepDefined = stepValue !== undefined && Number.isFinite(stepValue);

  if (taskDefined && stepDefined && Math.floor(taskValue!) !== Math.floor(stepValue!)) {
    return {
      ok: false,
      error: "Task and step correctionAttempt disagree; handoff refuses to proceed."
    };
  }
  if (taskDefined) {
    return { ok: true, attempt: Math.floor(taskValue!) };
  }
  if (stepDefined) {
    return { ok: true, attempt: Math.floor(stepValue!) };
  }
  return { ok: true, attempt: 0 };
}

function resolvePlan(
  data: LifeHarnessData,
  planId: string
): HarnessFeatureSprintPlan | undefined {
  return data.featureSprintPlans.find((item) => item.id === planId);
}

function resolveStep(
  plan: HarnessFeatureSprintPlan,
  stepId?: string
): HarnessFeatureSprintStep | undefined {
  const id = stepId?.trim() || plan.currentStepId;
  if (!id) {
    return undefined;
  }
  return plan.steps.find((item) => item.id === id);
}

function resolveTaskForStep(
  plan: HarnessFeatureSprintPlan,
  stepId: string
): HarnessFeatureSprintTask | undefined {
  if (!plan.sprintMap) {
    return undefined;
  }
  if (plan.executionTarget?.taskId) {
    const found = findTaskInFeatureSprintMap(plan.sprintMap, plan.executionTarget.taskId);
    // Exact linkedStepId match only — never bind an unlinked or differently-linked executionTarget
    // task to an arbitrary step, and do not fall through to another task while ET is set.
    if (found?.task.linkedStepId === stepId) {
      return found.task;
    }
    return undefined;
  }
  for (const sprint of plan.sprintMap.sprints) {
    for (const story of sprint.stories) {
      for (const task of story.tasks) {
        if (task.linkedStepId === stepId) {
          return task;
        }
      }
    }
  }
  return undefined;
}

/** Packet ownership task resolution — exported for fail-closed unit coverage. */
export function resolveHandoffTaskForStep(
  plan: HarnessFeatureSprintPlan,
  stepId: string
): HarnessFeatureSprintTask | undefined {
  return resolveTaskForStep(plan, stepId);
}

function requireKernelFrozenPlan(
  plan: HarnessFeatureSprintPlan | undefined
): { ok: true; plan: HarnessFeatureSprintPlan; revision: number } | { ok: false; error: string } {
  if (!plan) {
    return { ok: false, error: "Plan not found." };
  }
  if (!plan.clarifiedSpec) {
    return {
      ok: false,
      error: "Review-cycle handoff packets require a clarified spec (kernel-managed plans only)."
    };
  }
  if (plan.clarifiedSpec.status !== "frozen") {
    return {
      ok: false,
      error: "Review-cycle handoff packets require a frozen clarified specification."
    };
  }
  if (!Number.isFinite(plan.clarifiedSpec.revision)) {
    return { ok: false, error: "Clarified specification revision is missing." };
  }
  return { ok: true, plan, revision: Math.floor(plan.clarifiedSpec.revision) };
}

function extractFollowUpsFromVerdictText(text: string): string[] {
  const match = text.match(/\n\nFollow-ups:\n([\s\S]*)$/i);
  if (!match) {
    return [];
  }
  return match[1]
    .split("\n")
    .map((line) => line.replace(/^\s*-\s*/, "").trim())
    .filter(Boolean);
}

function stripFollowUpsSection(text: string): string {
  return text.replace(/\n\nFollow-ups:\n[\s\S]*$/i, "").trim();
}

/**
 * Freeze normalized findings from live imported needs_changes fields.
 * Prefers fence parse when present; otherwise synthesizes from live imported status/verdict.
 */
export function buildParsedFindingsFromLiveNeedsChanges(
  step: Pick<HarnessFeatureSprintStep, "reviewStatus" | "reviewVerdict" | "suggestedPrompt">
):
  | { ok: true; findings: HarnessFeatureSprintReviewCycleHandoffParsedFindings }
  | { ok: false; error: string } {
  if (step.reviewStatus !== "needs_changes") {
    return { ok: false, error: "Live reviewStatus must be needs_changes." };
  }
  const raw = step.reviewVerdict?.trim();
  if (!raw) {
    return { ok: false, error: "Imported reviewVerdict is required." };
  }

  const fenced = parseFeatureReviewVerdictBlock(raw);
  if (fenced) {
    if (fenced.status !== "needs_changes") {
      return {
        ok: false,
        error: `Parsed review status is ${fenced.status}, expected needs_changes.`
      };
    }
    return {
      ok: true,
      findings: {
        status: "needs_changes",
        verdict: fenced.verdict,
        nextPrompt: fenced.nextPrompt?.trim() || step.suggestedPrompt?.trim() || undefined,
        followUps: fenced.followUps ?? [],
        parserVersion: REVIEW_CYCLE_HANDOFF_PARSER_VERSION
      }
    };
  }

  return {
    ok: true,
    findings: {
      status: "needs_changes",
      verdict: stripFollowUpsSection(raw),
      nextPrompt: step.suggestedPrompt?.trim() || undefined,
      followUps: extractFollowUpsFromVerdictText(raw),
      parserVersion: REVIEW_CYCLE_HANDOFF_PARSER_VERSION
    }
  };
}

function attemptMatchesBinding(
  attempt: HarnessFeatureSprintExecutionAttempt,
  input: {
    planId: string;
    taskId: string;
    stepId: string;
    clarifiedSpecRevision: number;
  }
): boolean {
  if (attempt.planId !== input.planId) {
    return false;
  }
  if (!attempt.taskId?.trim() || attempt.taskId !== input.taskId) {
    return false;
  }
  if (!attempt.stepId?.trim() || attempt.stepId !== input.stepId) {
    return false;
  }
  if (
    attempt.clarifiedSpecRevision === undefined ||
    !Number.isFinite(attempt.clarifiedSpecRevision) ||
    attempt.clarifiedSpecRevision !== input.clarifiedSpecRevision
  ) {
    return false;
  }
  return true;
}

function pickUniqueNewestAttempt(
  candidates: HarnessFeatureSprintExecutionAttempt[]
):
  | { ok: true; attempt: HarnessFeatureSprintExecutionAttempt }
  | { ok: false; error: string } {
  if (candidates.length === 0) {
    return { ok: false, error: "No matching durable attempt found." };
  }
  if (candidates.length === 1) {
    return { ok: true, attempt: candidates[0]! };
  }
  const sorted = [...candidates].sort((a, b) => {
    const aKey = a.updatedAt || a.reconciledAt || a.claimedAt || "";
    const bKey = b.updatedAt || b.reconciledAt || b.claimedAt || "";
    return bKey.localeCompare(aKey);
  });
  const newest = sorted[0]!;
  const newestKey = newest.updatedAt || newest.reconciledAt || newest.claimedAt || "";
  const tied = sorted.filter((row) => {
    const key = row.updatedAt || row.reconciledAt || row.claimedAt || "";
    return key === newestKey;
  });
  if (tied.length !== 1) {
    return {
      ok: false,
      error: "Multiple matching durable attempts share the same timestamp; ownership is ambiguous."
    };
  }
  return { ok: true, attempt: newest };
}

function isCompletedReviewAttemptStatus(
  status: HarnessFeatureSprintExecutionAttempt["status"]
): boolean {
  return HANDOFF_REVIEW_ATTEMPT_STATUSES.has(status);
}

/**
 * Load and validate the exact persisted imported review owner.
 * Attempt history may corroborate but must never choose the owner.
 */
export function resolvePersistedImportedReviewOwner(input: {
  data: LifeHarnessData;
  planId: string;
  taskId: string;
  stepId: string;
  clarifiedSpecRevision: number;
  importedReviewAttemptId?: string;
}):
  | { ok: true; attempt: HarnessFeatureSprintExecutionAttempt }
  | { ok: false; error: string } {
  const trimmedId = input.importedReviewAttemptId?.trim();
  if (!trimmedId) {
    return {
      ok: false,
      error:
        "Persisted imported review attempt owner is required; durable correction snapshot refuses to guess from attempt history."
    };
  }

  const attempt = getFeatureSprintExecutionAttempt(input.data, trimmedId);
  if (!attempt) {
    return {
      ok: false,
      error: `Persisted imported review attempt owner ${trimmedId} was not found.`
    };
  }
  if (!isReviewProfile(attempt.profile)) {
    return {
      ok: false,
      error: `Persisted imported review attempt owner ${trimmedId} is not a review-profile attempt.`
    };
  }
  if (!isCompletedReviewAttemptStatus(attempt.status)) {
    return {
      ok: false,
      error: `Persisted imported review attempt owner ${trimmedId} must be response_received or reconciled (status: ${attempt.status}).`
    };
  }
  if (attempt.phase && attempt.phase !== "review") {
    return {
      ok: false,
      error: `Persisted imported review attempt owner ${trimmedId} phase must be review (got ${attempt.phase}).`
    };
  }
  if (
    !attemptMatchesBinding(attempt, {
      planId: input.planId,
      taskId: input.taskId,
      stepId: input.stepId,
      clarifiedSpecRevision: input.clarifiedSpecRevision
    })
  ) {
    return {
      ok: false,
      error:
        "Persisted imported review attempt owner no longer matches plan/task/step/clarified-spec revision lineage."
    };
  }
  return { ok: true, attempt };
}

/**
 * @deprecated Prefer resolvePersistedImportedReviewOwner — history-based newest matching is not authoritative.
 * Kept only as a named fail-closed stub so callers cannot silently restore the ownership bug.
 */
export function resolveOwningReviewAttemptForNeedsChanges(input: {
  data: LifeHarnessData;
  planId: string;
  taskId: string;
  stepId: string;
  clarifiedSpecRevision: number;
  importedReviewAttemptId?: string;
}):
  | { ok: true; attempt: HarnessFeatureSprintExecutionAttempt }
  | { ok: false; error: string } {
  return resolvePersistedImportedReviewOwner(input);
}

/**
 * Optional unique implementation attempt — omit when zero or ambiguous.
 * Newest-match is allowed only for this optional corroboration field, never for review ownership.
 */
export function resolveOptionalImplementationAttemptId(input: {
  data: LifeHarnessData;
  planId: string;
  taskId: string;
  stepId: string;
  clarifiedSpecRevision: number;
}): string | undefined {
  const candidates = listFeatureSprintExecutionAttempts(input.data).filter((row) => {
    if (!isImplementationProfile(row.profile)) {
      return false;
    }
    if (row.status !== "response_received" && row.status !== "reconciled") {
      return false;
    }
    if (row.phase && row.phase !== "implement") {
      return false;
    }
    return attemptMatchesBinding(row, input);
  });
  const picked = pickUniqueNewestAttempt(candidates);
  return picked.ok ? picked.attempt.attemptId : undefined;
}

export function validateSnapshotReviewAttemptStillBound(
  data: LifeHarnessData,
  handoff: HarnessFeatureSprintReviewCycleHandoff
): { ok: true; attempt: HarnessFeatureSprintExecutionAttempt } | { ok: false; error: string } {
  const attempt = getFeatureSprintExecutionAttempt(data, handoff.reviewAttemptId);
  if (!attempt) {
    return {
      ok: false,
      error: `Snapshot reviewAttemptId ${handoff.reviewAttemptId} was not found.`
    };
  }
  if (!isReviewProfile(attempt.profile)) {
    return { ok: false, error: "Snapshot reviewAttemptId is not a review-profile attempt." };
  }
  if (!isCompletedReviewAttemptStatus(attempt.status)) {
    return {
      ok: false,
      error: `Snapshot reviewAttemptId ${handoff.reviewAttemptId} must be response_received or reconciled (status: ${attempt.status}).`
    };
  }
  if (attempt.phase && attempt.phase !== "review") {
    return {
      ok: false,
      error: `Snapshot reviewAttemptId ${handoff.reviewAttemptId} phase must be review (got ${attempt.phase}).`
    };
  }
  if (
    !attemptMatchesBinding(attempt, {
      planId: handoff.planId,
      taskId: handoff.taskId,
      stepId: handoff.stepId,
      clarifiedSpecRevision: handoff.clarifiedSpecRevision
    })
  ) {
    return {
      ok: false,
      error: "Snapshot reviewAttemptId no longer matches plan/task/step/revision lineage."
    };
  }
  return { ok: true, attempt };
}

export type BuildReviewCycleHandoffSnapshotInput = {
  data: LifeHarnessData;
  plan: HarnessFeatureSprintPlan;
  task: HarnessFeatureSprintTask;
  step: HarnessFeatureSprintStep;
  now?: string;
};

/**
 * Build a complete launch_correction snapshot in memory. Caller must not mutate until this succeeds.
 */
export function buildReviewCycleHandoffSnapshot(
  input: BuildReviewCycleHandoffSnapshotInput
):
  | { ok: true; handoff: HarnessFeatureSprintReviewCycleHandoff }
  | { ok: false; error: string } {
  const frozen = requireKernelFrozenPlan(input.plan);
  if (!frozen.ok) {
    return frozen;
  }

  if (input.step.reviewStatus !== "needs_changes") {
    return {
      ok: false,
      error: "launch_correction requires an imported needs_changes reviewStatus on the step."
    };
  }
  if (!input.step.reviewVerdict?.trim()) {
    return {
      ok: false,
      error: "launch_correction requires an imported reviewVerdict (staged-only output is rejected)."
    };
  }
  if (!input.step.reviewStatus && input.step.reviewVerdict?.trim()) {
    return { ok: false, error: "Staged review output without reviewStatus cannot be snapshotted." };
  }

  const parsed = buildParsedFindingsFromLiveNeedsChanges(input.step);
  if (!parsed.ok) {
    return parsed;
  }

  const binding = {
    data: input.data,
    planId: input.plan.id,
    taskId: input.task.id,
    stepId: input.step.id,
    clarifiedSpecRevision: frozen.revision,
    importedReviewAttemptId: input.step.importedReviewAttemptId
  };

  const owningReview = resolvePersistedImportedReviewOwner(binding);
  if (!owningReview.ok) {
    return owningReview;
  }

  const implementationAttemptId = resolveOptionalImplementationAttemptId(binding);
  const capturedAt = input.now ?? new Date().toISOString();
  const currentCycle = getCanonicalCorrectionAttempt(input.task, input.step);
  if (!currentCycle.ok) {
    return currentCycle;
  }
  const correctionCycle = currentCycle.attempt + 1;

  const handoff: HarnessFeatureSprintReviewCycleHandoff = {
    handoffId: buildReviewCycleHandoffId({
      planId: input.plan.id,
      taskId: input.task.id,
      stepId: input.step.id,
      clarifiedSpecRevision: frozen.revision,
      reviewAttemptId: owningReview.attempt.attemptId,
      correctionCycle
    }),
    planId: input.plan.id,
    taskId: input.task.id,
    stepId: input.step.id,
    clarifiedSpecRevision: frozen.revision,
    capturedFromStateRevision: resolvePlanStateRevision(input.plan),
    reviewStatus: "needs_changes",
    reviewVerdict: input.step.reviewVerdict.trim(),
    reviewAttemptId: owningReview.attempt.attemptId,
    correctionCycle,
    ...(implementationAttemptId ? { implementationAttemptId } : {}),
    ...(input.step.suggestedPrompt?.trim()
      ? { suggestedPrompt: input.step.suggestedPrompt.trim() }
      : {}),
    ...(input.step.implementationProof
      ? { originalImplementationProof: { ...input.step.implementationProof } }
      : {}),
    parsedFindings: parsed.findings,
    capturedAt,
    source: "launch_correction"
  };

  return { ok: true, handoff };
}

function formatProofSection(
  title: string,
  proof: HarnessFeatureSprintStep["implementationProof"] | undefined
): string[] {
  if (!proof) {
    return [`## ${title}`, "- (none)", ""];
  }
  const lines = [
    `## ${title}`,
    `- Verification: ${proof.verificationResult}`,
    `- Files changed: ${proof.filesChanged.join(", ") || "(none listed)"}`,
    ""
  ];
  if (proof.testsRun?.length) {
    lines.push("- Tests run:", ...proof.testsRun.map((item) => `  - ${item}`), "");
  }
  if (proof.knownRisks?.length) {
    lines.push("- Known risks:", ...proof.knownRisks.map((item) => `  - ${item}`), "");
  }
  if (proof.correctionEvidence) {
    lines.push(
      "### Exact correction evidence",
      `- Correction cycle: ${proof.correctionEvidence.correctionCycle}`,
      `- Correction attempt: ${proof.correctionEvidence.attemptId}`,
      `- Prior review attempt: ${proof.correctionEvidence.priorReviewAttemptId}`,
      "- Findings addressed:",
      ...proof.correctionEvidence.findingsAddressed.map((item) => `  - ${item}`),
      "- Unresolved findings:",
      ...(proof.correctionEvidence.unresolvedFindings.length
        ? proof.correctionEvidence.unresolvedFindings.map((item) => `  - ${item}`)
        : ["  - (none reported)"]),
      ""
    );
  }
  if (proof.rawOutput?.trim()) {
    lines.push("### Proof raw output", proof.rawOutput.trim(), "");
  }
  return lines;
}

function formatLineageSection(input: {
  planId: string;
  taskId: string;
  stepId: string;
  clarifiedSpecRevision: number;
  currentStateRevision: number;
  capturedFromStateRevision?: number;
  reviewAttemptId?: string;
  implementationAttemptId?: string;
}): string[] {
  const lines = [
    "## Lineage",
    `- Plan ID: ${input.planId}`,
    `- Task ID: ${input.taskId}`,
    `- Step ID: ${input.stepId}`,
    `- Clarified-spec revision: ${input.clarifiedSpecRevision}`,
    `- Current state revision: ${input.currentStateRevision}`
  ];
  if (input.capturedFromStateRevision !== undefined) {
    lines.push(
      `- Captured from state revision (provenance): ${input.capturedFromStateRevision}`
    );
  }
  if (input.reviewAttemptId) {
    lines.push(`- Review attempt ID: ${input.reviewAttemptId}`);
  }
  if (input.implementationAttemptId) {
    lines.push(`- Implementation attempt ID: ${input.implementationAttemptId}`);
  }
  lines.push("");
  return lines;
}

function formatClarifiedSpecSection(plan: HarnessFeatureSprintPlan): string[] {
  const spec = plan.clarifiedSpec!;
  return [
    "## Frozen clarified specification",
    `- Revision: ${spec.revision}`,
    `- Objective: ${spec.objective}`,
    `- User intent: ${spec.userIntent}`,
    "",
    "### Acceptance criteria",
    ...spec.acceptanceCriteria.map((item) => `- ${item}`),
    "",
    ...(spec.nonGoals?.length
      ? ["### Non-goals", ...spec.nonGoals.map((item) => `- ${item}`), ""]
      : []),
    ...(spec.constraints?.length
      ? ["### Constraints", ...spec.constraints.map((item) => `- ${item}`), ""]
      : [])
  ];
}

function formatVerifyCommands(step: HarnessFeatureSprintStep, plan: HarnessFeatureSprintPlan): string[] {
  const fromAudit = step.promptAudit?.verificationCommands ?? [];
  const fromContract =
    plan.sprintMap && plan.executionTarget
      ? findTaskInFeatureSprintMap(plan.sprintMap, plan.executionTarget.taskId)?.task
          .verificationRequirements?.map((item) => item.command)
          .filter((item): item is string => Boolean(item?.trim())) ?? []
      : [];
  const commands = [...fromAudit, ...fromContract].map((item) => item.trim()).filter(Boolean);
  const unique = [...new Set(commands)];
  const effective = unique.length > 0 ? unique : ["npm run typecheck", "npm test"];
  return ["## Required validation commands", ...effective.map((item) => `- ${item}`), ""];
}

export function buildFeatureStepCorrectionHandoffPacket(
  data: LifeHarnessData,
  planId: string,
  stepId?: string
): FeaturePacketBuildResult {
  const plan = resolvePlan(data, planId);
  const frozen = requireKernelFrozenPlan(plan);
  if (!frozen.ok) {
    return frozen;
  }
  const step = resolveStep(frozen.plan, stepId);
  if (!step) {
    return { ok: false, error: "No current step resolved for correction handoff packet." };
  }
  if (step.reviewVerdict?.trim() && !step.reviewStatus) {
    return {
      ok: false,
      error: "Staged review output without reviewStatus cannot build a correction handoff packet."
    };
  }
  const hasLiveVerdict =
    step.reviewStatus === "needs_changes" && Boolean(step.reviewVerdict?.trim());
  const snapshot = step.reviewCycleHandoff;
  if (!hasLiveVerdict && !snapshot) {
    return {
      ok: false,
      error:
        "Correction handoff requires a live imported needs_changes verdict or a persisted review-cycle snapshot."
    };
  }

  const task = resolveTaskForStep(frozen.plan, step.id);
  if (!task) {
    return { ok: false, error: "Could not resolve Sprint Map task for the current step." };
  }

  const correctionAttempt = getCanonicalCorrectionAttempt(task, step);
  if (!correctionAttempt.ok) {
    return correctionAttempt;
  }

  let reviewAttemptId: string;
  let implementationAttemptId: string | undefined;
  let parsedFindings: HarnessFeatureSprintReviewCycleHandoffParsedFindings;
  let reviewVerdict: string;
  let originalProof: HarnessFeatureSprintStep["implementationProof"] | undefined;
  let correctionCycle: number;
  if (hasLiveVerdict) {
    const binding = {
      data,
      planId: frozen.plan.id,
      taskId: task.id,
      stepId: step.id,
      clarifiedSpecRevision: frozen.revision,
      importedReviewAttemptId: step.importedReviewAttemptId
    };
    const owningReview = resolvePersistedImportedReviewOwner(binding);
    if (!owningReview.ok) {
      return owningReview;
    }
    const parsed = buildParsedFindingsFromLiveNeedsChanges(step);
    if (!parsed.ok) {
      return parsed;
    }
    reviewAttemptId = owningReview.attempt.attemptId;
    implementationAttemptId = resolveOptionalImplementationAttemptId(binding);
    parsedFindings = parsed.findings;
    reviewVerdict = step.reviewVerdict!.trim();
    originalProof = step.implementationProof;
    correctionCycle = correctionAttempt.attempt + 1;
  } else {
    if (
      !snapshot ||
      snapshot.planId !== frozen.plan.id ||
      snapshot.taskId !== task.id ||
      snapshot.stepId !== step.id ||
      snapshot.clarifiedSpecRevision !== frozen.revision ||
      snapshot.reviewStatus !== "needs_changes" ||
      !snapshot.parsedFindings
    ) {
      return { ok: false, error: "Persisted review-cycle handoff is missing or incompatible." };
    }
    const bound = validateSnapshotReviewAttemptStillBound(data, snapshot);
    if (!bound.ok) {
      return bound;
    }
    correctionCycle = snapshot.correctionCycle ?? correctionAttempt.attempt;
    if (correctionCycle <= 0 || correctionAttempt.attempt !== correctionCycle) {
      return { ok: false, error: "Persisted review-cycle correction identity is incompatible." };
    }
    const expectedHandoffId = buildReviewCycleHandoffId({
      planId: snapshot.planId,
      taskId: snapshot.taskId,
      stepId: snapshot.stepId,
      clarifiedSpecRevision: snapshot.clarifiedSpecRevision,
      reviewAttemptId: snapshot.reviewAttemptId,
      correctionCycle
    });
    if (snapshot.handoffId && snapshot.handoffId !== expectedHandoffId) {
      return { ok: false, error: "Persisted review-cycle handoff identity is incompatible." };
    }
    reviewAttemptId = snapshot.reviewAttemptId;
    implementationAttemptId = snapshot.implementationAttemptId;
    parsedFindings = snapshot.parsedFindings;
    reviewVerdict = snapshot.reviewVerdict;
    originalProof = snapshot.originalImplementationProof;
  }

  const localization = step.promptLocalization;
  const lines: string[] = [
    `# Feature Step Correction Handoff — ${step.title}`,
    "",
    ...formatLineageSection({
      planId: frozen.plan.id,
      taskId: task.id,
      stepId: step.id,
      clarifiedSpecRevision: frozen.revision,
      currentStateRevision: resolvePlanStateRevision(frozen.plan),
      reviewAttemptId,
      implementationAttemptId
    }),
    ...formatClarifiedSpecSection(frozen.plan),
    "## Localized plan / current step",
    `- Step title: ${step.title}`,
    `- Step goal: ${step.goal}`,
    `- Task objective: ${task.objective}`,
    `- Canonical correction cycle: ${correctionCycle}`,
    "",
    ...(localization
      ? [
          "### Localization",
          `- Revised implementation prompt: ${localization.revisedImplementationPrompt}`,
          ...(localization.likelyFiles.length
            ? ["- Likely files:", ...localization.likelyFiles.map((item) => `  - ${item}`)]
            : []),
          ...(localization.risks.length
            ? ["- Risks:", ...localization.risks.map((item) => `  - ${item}`)]
            : []),
          ""
        ]
      : ["### Localization", "- (none saved)", ""]),
    "## Original implementation contract",
    `- Task ID: ${task.id}`,
    `- Allowed paths: ${(task.scope.allowedPaths ?? []).join(", ") || "(unspecified)"}`,
    `- Forbidden paths: ${(task.scope.forbiddenPaths ?? []).join(", ") || "(none)"}`,
    "",
    ...formatProofSection("Saved implementation evidence", originalProof),
    `## Imported review verdict (${hasLiveVerdict ? "live" : "persisted snapshot"})`,
    `- Status: needs_changes`,
    `- Owning review attempt: ${reviewAttemptId}`,
    "",
    reviewVerdict,
    "",
    "## Structured reviewer findings",
    `- Verdict: ${parsedFindings.verdict}`,
    ...(parsedFindings.nextPrompt
      ? [`- Next prompt / corrections requested: ${parsedFindings.nextPrompt}`]
      : []),
    ...(parsedFindings.followUps.length
      ? ["- Follow-ups:", ...parsedFindings.followUps.map((item) => `  - ${item}`)]
      : ["- Follow-ups: (none)"]),
    `- Parser version: ${parsedFindings.parserVersion}`,
    "",
    "## Exact corrections requested",
    parsedFindings.nextPrompt?.trim() ||
      snapshot?.suggestedPrompt?.trim() ||
      step.suggestedPrompt?.trim() ||
      parsedFindings.verdict,
    "",
    "## Scope exclusions",
    ...(frozen.plan.nonGoals.length
      ? frozen.plan.nonGoals.map((item) => `- ${item}`)
      : ["- (none listed on plan)"]),
    ...(task.scope.forbiddenPaths?.length
      ? task.scope.forbiddenPaths.map((item) => `- Forbidden path: ${item}`)
      : []),
    "",
    ...formatVerifyCommands(step, frozen.plan),
    "## Hard constraints",
    "- Do not commit or push.",
    "- Do not open a pull request.",
    "- Keep the correction bounded to the imported findings.",
    "",
    "## Required correction result",
    "Return exactly one ```feature-correction-result fence containing JSON with:",
    "- findingsAddressed: non-empty string[]",
    "- filesChanged: non-empty string[]",
    "- verificationCommands: non-empty string[]",
    "- verificationResults: non-empty string[]",
    "- unresolvedFindings: string[] (empty only when truthfully resolved)",
    `- correctionCycle: ${correctionCycle}`,
    `- priorReviewAttemptId: ${reviewAttemptId}`,
    "- attemptId: the exact durable correction attempt ID",
    `- planId: ${frozen.plan.id}`,
    `- taskId: ${task.id}`,
    `- stepId: ${step.id}`,
    `- clarifiedSpecRevision: ${frozen.revision}`,
    `- reviewCycleHandoffId: ${
      snapshot?.handoffId ??
      buildReviewCycleHandoffId({
        planId: frozen.plan.id,
        taskId: task.id,
        stepId: step.id,
        clarifiedSpecRevision: frozen.revision,
        reviewAttemptId,
        correctionCycle
      })
    }`,
    ""
  ];

  return { ok: true, markdown: lines.join("\n") };
}

export function buildFeatureStepRereviewHandoffPacket(
  data: LifeHarnessData,
  planId: string,
  stepId?: string,
  options: {
    verdictOwnership?: {
      attemptId: string;
      planId: string;
      taskId: string;
      stepId: string;
      clarifiedSpecRevision: number;
      correctionCycle: number;
      priorReviewAttemptId: string;
      correctionAttemptId: string;
      reviewCycleHandoffId: string;
    };
  } = {}
): FeaturePacketBuildResult {
  const plan = resolvePlan(data, planId);
  const frozen = requireKernelFrozenPlan(plan);
  if (!frozen.ok) {
    return frozen;
  }
  const step = resolveStep(frozen.plan, stepId);
  if (!step) {
    return { ok: false, error: "No current step resolved for rereview handoff packet." };
  }

  const handoff = step.reviewCycleHandoff;
  if (!handoff || handoff.source !== "launch_correction") {
    return {
      ok: false,
      error: "Rereview handoff requires a launch_correction reviewCycleHandoff snapshot."
    };
  }
  if (
    handoff.planId !== frozen.plan.id ||
    handoff.stepId !== step.id ||
    handoff.clarifiedSpecRevision !== frozen.revision
  ) {
    return {
      ok: false,
      error: "reviewCycleHandoff plan/step/clarified-spec revision does not match the current step."
    };
  }

  const task = resolveTaskForStep(frozen.plan, step.id);
  if (!task) {
    return { ok: false, error: "Could not resolve Sprint Map task for the current step." };
  }
  if (handoff.taskId !== task.id) {
    return { ok: false, error: "reviewCycleHandoff taskId does not match the current task." };
  }

  const correctionAttempt = getCanonicalCorrectionAttempt(task, step);
  if (!correctionAttempt.ok) {
    return correctionAttempt;
  }
  if (correctionAttempt.attempt <= 0) {
    return {
      ok: false,
      error: "Rereview handoff requires canonical correctionAttempt > 0."
    };
  }
  if (!step.implementationProof) {
    return {
      ok: false,
      error: "Rereview handoff requires saved correction implementation proof."
    };
  }
  if (step.reviewStatus) {
    return {
      ok: false,
      error: "Rereview handoff expects no live reviewStatus yet (import is still pending)."
    };
  }
  if (step.reviewVerdict?.trim() && !step.reviewStatus) {
    return {
      ok: false,
      error: "Staged live review output must not mix with snapshot prior findings."
    };
  }

  const bound = validateSnapshotReviewAttemptStillBound(data, handoff);
  if (!bound.ok) {
    return bound;
  }
  const correctionAttemptId = step.implementationProof.sourceAttemptId?.trim();
  if (options.verdictOwnership) {
    const durableCorrectionAttempt = correctionAttemptId
      ? getFeatureSprintExecutionAttempt(data, correctionAttemptId)
      : undefined;
    const expectedHandoffId =
      handoff.handoffId ??
      buildReviewCycleHandoffId({
        planId: handoff.planId,
        taskId: handoff.taskId,
        stepId: handoff.stepId,
        clarifiedSpecRevision: handoff.clarifiedSpecRevision,
        reviewAttemptId: handoff.reviewAttemptId,
        correctionCycle: correctionAttempt.attempt
      });
    if (
      !durableCorrectionAttempt ||
      durableCorrectionAttempt.purpose !== "correction" ||
      durableCorrectionAttempt.planId !== handoff.planId ||
      durableCorrectionAttempt.taskId !== handoff.taskId ||
      durableCorrectionAttempt.stepId !== handoff.stepId ||
      durableCorrectionAttempt.clarifiedSpecRevision !== handoff.clarifiedSpecRevision ||
      durableCorrectionAttempt.correctionCycle !== correctionAttempt.attempt ||
      durableCorrectionAttempt.priorReviewAttemptId !== handoff.reviewAttemptId ||
      durableCorrectionAttempt.reviewCycleHandoffId !== expectedHandoffId ||
      (handoff.correctionCycle !== undefined &&
        handoff.correctionCycle !== correctionAttempt.attempt) ||
      options.verdictOwnership.attemptId.trim() === "" ||
      options.verdictOwnership.planId !== handoff.planId ||
      options.verdictOwnership.taskId !== handoff.taskId ||
      options.verdictOwnership.stepId !== handoff.stepId ||
      options.verdictOwnership.clarifiedSpecRevision !== handoff.clarifiedSpecRevision ||
      options.verdictOwnership.correctionAttemptId !== durableCorrectionAttempt.attemptId ||
      options.verdictOwnership.correctionCycle !== correctionAttempt.attempt ||
      options.verdictOwnership.priorReviewAttemptId !== handoff.reviewAttemptId ||
      options.verdictOwnership.reviewCycleHandoffId !== expectedHandoffId
    ) {
      return {
        ok: false,
        error: "Durable rereview ownership is incompatible with exact correction lineage."
      };
    }
  }

  const findings = handoff.parsedFindings;
  const lines: string[] = [
    `# Feature Step Re-review Handoff — ${step.title}`,
    "",
    "Focused re-review after correction. Verify targeted corrections and relevant regressions.",
    "Do not repeat a full architecture review unless a correction introduced a new architectural risk.",
    "",
    ...formatLineageSection({
      planId: handoff.planId,
      taskId: handoff.taskId,
      stepId: handoff.stepId,
      clarifiedSpecRevision: handoff.clarifiedSpecRevision,
      currentStateRevision: resolvePlanStateRevision(frozen.plan),
      capturedFromStateRevision: handoff.capturedFromStateRevision,
      reviewAttemptId: handoff.reviewAttemptId,
      implementationAttemptId: handoff.implementationAttemptId
    }),
    ...formatClarifiedSpecSection(frozen.plan),
    ...formatProofSection(
      "Original implementation (from snapshot)",
      handoff.originalImplementationProof
    ),
    "## Imported reviewer findings (from snapshot only)",
    `- Status: ${handoff.reviewStatus}`,
    `- Snapshot review attempt: ${handoff.reviewAttemptId}`,
    "",
    handoff.reviewVerdict,
    "",
    ...(findings
      ? [
          "## Structured findings (frozen at snapshot)",
          `- Verdict: ${findings.verdict}`,
          ...(findings.nextPrompt ? [`- Next prompt: ${findings.nextPrompt}`] : []),
          ...(findings.followUps.length
            ? ["- Follow-ups:", ...findings.followUps.map((item) => `  - ${item}`)]
            : ["- Follow-ups: (none)"]),
          `- Parser version: ${findings.parserVersion}`,
          ""
        ]
      : []),
    "## Requested corrections",
    findings?.nextPrompt?.trim() ||
      handoff.suggestedPrompt?.trim() ||
      findings?.verdict ||
      handoff.reviewVerdict,
    "",
    ...formatProofSection("Correction implementation and evidence (current)", step.implementationProof),
    "## Current rereview target",
    `- Step: ${step.title} (${step.id})`,
    `- Canonical correction attempt: ${correctionAttempt.attempt}`,
    "- Confirm each requested correction is addressed.",
    "- Check for regressions in adjacent acceptance criteria and verification commands.",
    "",
    "## Findings that remain unresolved",
    "- Treat snapshot follow-ups and requested corrections as the unresolved checklist until this rereview imports a new verdict.",
    ...(findings?.followUps?.length
      ? findings.followUps.map((item) => `- ${item}`)
      : ["- (see requested corrections above)"]),
    "",
    "## Required verdict values",
    "Return a ```feature-review-verdict fence with status one of:",
    "- accepted",
    "- needs_changes",
    "- blocked",
    "",
    "## Required fenced verdict block",
    "```feature-review-verdict",
    JSON.stringify(
      {
        status: "accepted",
        verdict: "...",
        nextPrompt: "...",
        followUps: ["..."],
        ...(options.verdictOwnership ?? {})
      },
      null,
      2
    ),
    "```",
    "",
    ...formatVerifyCommands(step, frozen.plan),
    "## Hard constraints",
    "- Do not commit or push.",
    "- Do not open a pull request.",
    "- Do not invent prior findings outside the snapshot lineage.",
    ""
  ];

  return { ok: true, markdown: lines.join("\n") };
}

export type ReviewCycleHandoffPresentationKind = "correction" | "rereview";

export function resolveReviewCycleHandoffForLegalAction(input: {
  data: LifeHarnessData;
  planId: string;
  stepId?: string;
  action: string;
}):
  | { kind: ReviewCycleHandoffPresentationKind; result: FeaturePacketBuildResult }
  | undefined {
  if (input.action === "launch_correction") {
    return {
      kind: "correction",
      result: buildFeatureStepCorrectionHandoffPacket(input.data, input.planId, input.stepId)
    };
  }
  if (input.action === "launch_review") {
    const plan = resolvePlan(input.data, input.planId);
    if (!plan) {
      return undefined;
    }
    const step = resolveStep(plan, input.stepId);
    const task = step ? resolveTaskForStep(plan, step.id) : undefined;
    const attempt = getCanonicalCorrectionAttempt(task, step);
    if (!attempt.ok || attempt.attempt <= 0) {
      if (!step?.reviewCycleHandoff) {
        return undefined;
      }
    }
    if ((attempt.ok && attempt.attempt > 0) || step?.reviewCycleHandoff) {
      return {
        kind: "rereview",
        result: buildFeatureStepRereviewHandoffPacket(input.data, input.planId, input.stepId)
      };
    }
  }
  return undefined;
}

/**
 * Passive copy helper: clipboard only. Never applies legal actions or launches workers.
 */
export function createReviewCycleHandoffCopyHandler(input: {
  getMarkdown: () => string | undefined;
  copyText: (markdown: string) => void | Promise<void>;
}): () => void {
  return () => {
    const markdown = input.getMarkdown()?.trim();
    if (!markdown) {
      return;
    }
    void input.copyText(markdown);
  };
}
