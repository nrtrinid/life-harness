import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState
} from "react";
import { Platform } from "react-native";

import { buildPostApproveApplicationHref } from "../core/applicationResumeAction";
import {
  applyAddJobSource,
  applyClearCareerSourcePack,
  applyApproveJobCandidate,
  applyAddDefaultResumeModulesToPacket,
  applyBackfillResumeDraftPacket,
  applyPatchResumeModule,
  applySetResumeDraftPacketModuleForSection,
  applyToggleResumeDraftPacketModule,
  type ResumeModulePatch,
  applyCompleteAgentSessionWithEvidence,
  applyImportCareerSourcePack,
  applyCardStateChange,
  applyCreateCard,
  applyCareerIntake,
  applyDismissDemoTriageAction,
  applyDismissJobCandidate,
  applyJobCandidateIntake,
  applyMvd,
  applyPounce,
  applyQuickCapture,
  applyResumeExportedForCard,
  applyRunJobSourceResult,
  applySalvage,
  applySaveJobCandidate,
  applySaveJobSourceWithOptionalImport,
  applySetMainQuest,
  applyUpdateJobSource,
  type CreateCardInput,
  withProofSuffix,
  type JobSourceInput,
  type JobSourcePatch
} from "../core/actions";
import { type CareerIntakeInput } from "../core/career";
import type { LifeHarnessData } from "../core/lifeHarnessData";
import { buildFitFinderResult, type FitFinderResult, type JobCandidateIntakeInput } from "../core/jobScout";
import {
  buildRunAllSummary,
  formatRunBatchNotice,
  getDueJobSources,
  getHealthyJobSources,
  getRunnableJobSources,
  HEALTHY_RUN_EMPTY_MESSAGE,
  type RunBatchSummary,
  type SourceRunOutcome
} from "../core/jobSourceSchedule";
import { applyPackModeToSources } from "../core/jobSourcePack";
import {
  buildFetchErrorRunOutput,
  canRunJobSource,
  type JobSourceRunOutput
} from "../core/jobSourceRunner";
import {
  RUNNER_UNREACHABLE_MESSAGE
} from "../core/jobScoutRunnerClient";
import {
  isRunnerUnreachableMutationError,
  runnerUnreachableMessage,
  useRunJobSourceMutation
} from "../network";
import { applyAppSessionStart } from "../core/briefing";
import {
  applyDeleteChatSummary,
  applySaveChatSummary
} from "../core/harnessMemory";
import {
  applyDeleteMemoryItem,
  applySaveMemoryItem,
  applyToggleMemoryItemActive,
  applyUpdateMemoryItem
} from "../core/harnessMemoryBank";
import {
  applyConfirmedAssistantAction,
  type AssistantProposedAction
} from "../core/assistantActionRegistry";
import {
  applyCreateAgentSessionForCard,
  applyDeleteAgentSession,
  applyUpdateAgentSession,
  type HarnessAgentSessionCompleteInput,
  type HarnessAgentSessionCreateInput,
  type HarnessAgentSessionUpdateInput
} from "../core/agentSessionLog";
import {
  abandonFeatureSprintExecutionAttempt,
  attachFeatureSprintExecutionAttemptResponse,
  claimFeatureSprintExecutionAttempt,
  type ClaimFeatureSprintExecutionAttemptInput,
  getFeatureSprintExecutionAttempt,
  markFeatureSprintExecutionAttemptAmbiguous,
  markFeatureSprintExecutionAttemptLaunching,
  markFeatureSprintExecutionAttemptRunning,
  reconcileFeatureSprintExecutionAttempt
} from "../core/featureSprintExecutionAttempt";
import {
  applyRecoveredFeatureSprintRunnerStatus,
  shouldPreserveRecoveredRunnerSuccess,
  shouldPreserveSucceededRunnerHistory
} from "../core/featureSprintRecoveredRunnerStatus";
import {
  applyFeatureSprintLegalAction,
  type ApplyFeatureSprintLegalActionInput
} from "../core/featureSprintApplyLegalAction";
import {
  adoptSavedFeatureSpecAsClarifiedDraft,
  applyClarificationAnswersForPlan,
  formatFeatureSprintLegalActionFailure,
  mergeFeatureSprintActionAuditEntry
} from "../core/featureSprintManualKernelBridge";
import {
  applyAdvanceFeatureSprintStep,
  applyCompleteFeatureSprintPlan,
  applyCreateFeatureSprintPlanForCard,
  applyDeleteFeatureSprintPlan,
  applyUpdateFeatureSprintPlan,
  applyUpdateFeatureSprintStep,
  advanceFeatureSprintStep,
  adoptNextSliceProposalForPlan,
  createFeatureSprintPlanForCard,
  deleteFeatureSprintPlan,
  importFeatureSpecUpdateFromText,
  importFeatureReviewVerdictFromText,
  importFeaturePromptLocalizationFromText,
  importFeaturePromptAuditFromText,
  importFeatureSprintPlanFromText,
  normalizeImplementationProofForStep,
  approveFeatureSpecForPlan,
  saveFeatureSpecForCard,
  updateFeatureSprintPlan,
  type FeatureSprintPlanCreateInput,
  type FeatureSprintPlanUpdateInput,
  type FeatureSprintStepUpdateInput,
  type FeatureSpecSaveInput
} from "../core/featureSprintOrchestrator";
import type { HarnessFeatureSprintNextLegalAction } from "../core/featureSprintTaskContract";
import type { FeatureSprintRunnerResponse, FeatureSprintWorktreeCleanupResponse } from "../core/featureSprintRunner";
import {
  completeFeatureSprintRunnerRun,
  createFeatureSprintRunnerRun,
  markFeatureSprintRunnerRunWorktreeCleanup,
  markMostRecentFeatureSprintRunnerRunImported,
  markReviewRunnerRunImportedForVerdict,
  type FeatureSprintRunnerRunCreateInput,
  type FeatureSprintRunnerRunImportMarkFilter,
  type ReviewRunnerRunImportMarkInput
} from "../core/featureSprintRunnerHistory";
import {
  applyDeleteProjectForCard,
  applyUpsertProjectForCard,
  type HarnessProjectUpsertInput
} from "../core/projectRegistry";
import { nowIso } from "../core/ids";
import { createCleanBootstrapState, createSeedState } from "../data/createSeedState";
import {
  clearPersistedState,
  loadPersistedState,
  localStorageAdapter,
  parseImportJson,
  savePersistedState,
  serializeEnvelope
} from "../storage/persistence";
import {
  createLifeHarnessPersistenceCoordinator,
  LIFE_HARNESS_AUTOSAVE_DEBOUNCE_MS
} from "./lifeHarness/persistenceCoordinator";
import {
  createFeatureSprintUiOrchestrationStatePort,
  persistLifeHarnessDataSync
} from "./lifeHarness/featureSprintUiOrchestrationStatePort";
import type { FeatureSprintOrchestrationStatePort } from "./lifeHarness/featureSprintOrchestrationStatePort";
import type {
  CardState,
  DailyState,
  HarnessChatSummary,
  HarnessMemoryItem,
  JobSource,
  JobSourcePack,
  LifeCard,
  LifeLogEntry,
  ProofItem,
  ResumeModuleSection
} from "../core/types";

export interface BatchRunProgress {
  current: number;
  total: number;
  sourceName: string;
}

type LifeHarnessAction =
  | { type: "app_session_started" }
  | { type: "pounce" }
  | { type: "mvd_completed" }
  | { type: "salvage_completed"; optionLabel: string }
  | { type: "quick_capture_applied"; state: LifeHarnessData }
  | { type: "card_state_applied"; state: LifeHarnessData }
  | { type: "main_quest_applied"; state: LifeHarnessData }
  | { type: "create_card_applied"; state: LifeHarnessData }
  | { type: "demo_triage_dismissed"; state: LifeHarnessData }
  | { type: "career_intake_applied"; state: LifeHarnessData }
  | { type: "job_candidate_intake_applied"; state: LifeHarnessData }
  | { type: "job_candidate_updated"; state: LifeHarnessData }
  | { type: "job_source_updated"; state: LifeHarnessData }
  | { type: "save_chat_summary"; summary: HarnessChatSummary }
  | { type: "delete_chat_summary"; summaryId: string }
  | { type: "save_memory_item"; item: HarnessMemoryItem }
  | { type: "delete_memory_item"; itemId: string }
  | { type: "update_memory_item"; item: HarnessMemoryItem }
  | { type: "toggle_memory_item_active"; itemId: string }
  | { type: "save_project"; input: HarnessProjectUpsertInput }
  | { type: "delete_project"; cardId: string }
  | { type: "create_agent_session"; input: HarnessAgentSessionCreateInput }
  | { type: "update_agent_session"; sessionId: string; patch: HarnessAgentSessionUpdateInput }
  | {
      type: "complete_agent_session";
      sessionId: string;
      input: HarnessAgentSessionCompleteInput;
    }
  | { type: "delete_agent_session"; sessionId: string }
  | { type: "create_feature_sprint_plan"; input: FeatureSprintPlanCreateInput }
  | { type: "update_feature_sprint_plan"; planId: string; patch: FeatureSprintPlanUpdateInput }
  | {
      type: "update_feature_sprint_step";
      planId: string;
      stepId: string;
      patch: FeatureSprintStepUpdateInput;
    }
  | { type: "advance_feature_sprint_step"; planId: string; stepId: string }
  | {
      type: "complete_feature_sprint_plan";
      planId: string;
      input?: { proofText?: string };
    }
  | { type: "delete_feature_sprint_plan"; planId: string }
  | { type: "state_replaced"; state: LifeHarnessData };

interface LifeHarnessContextValue extends LifeHarnessData {
  persistenceAvailable: boolean;
  pounce: () => { ok: boolean; message?: string };
  completeMinimumViableDay: () => { ok: boolean; message?: string };
  completeSalvage: (optionLabel: string) => { ok: boolean; message?: string };
  submitQuickCapture: (rawText: string) => {
    ok: boolean;
    message?: string;
    suggestedCardState?: { cardId: string; state: CardState; label: string };
  };
  submitCareerIntake: (input: CareerIntakeInput) => {
    ok: boolean;
    message?: string;
    cardId?: string;
    suggestedCardState?: { cardId: string; state: CardState; label: string };
  };
  submitJobCandidateIntake: (
    input: JobCandidateIntakeInput
  ) => { ok: boolean; message?: string; candidateId?: string };
  saveJobCandidate: (candidateId: string) => { ok: boolean; message?: string };
  dismissJobCandidate: (candidateId: string) => { ok: boolean; message?: string };
  approveJobCandidate: (
    candidateId: string
  ) => { ok: boolean; message?: string; cardId?: string; candidateId?: string; cardHref?: string };
  backfillResumeDraftPacket: (cardId: string) => { ok: boolean; message?: string };
  toggleResumeDraftPacketModule: (
    cardId: string,
    moduleId: string
  ) => { ok: boolean; message?: string };
  setResumeDraftPacketModuleForSection: (
    cardId: string,
    section: ResumeModuleSection,
    moduleId: string
  ) => { ok: boolean; message?: string };
  addDefaultResumeModulesToPacket: (cardId: string) => { ok: boolean; message?: string };
  patchResumeModule: (
    moduleId: string,
    patch: ResumeModulePatch
  ) => { ok: boolean; message?: string };
  importCareerSourcePack: (json: string) => { ok: boolean; message?: string };
  clearCareerSourcePack: () => { ok: boolean; message?: string };
  addJobSource: (input: JobSourceInput) => { ok: boolean; message?: string };
  saveJobSourceFromSetup: (
    input: JobSourceInput,
    previewOutput?: JobSourceRunOutput,
    importPreview?: boolean
  ) => { ok: boolean; message?: string };
  updateJobSource: (sourceId: string, patch: JobSourcePatch) => { ok: boolean; message?: string };
  recordJobSourceRun: (
    source: JobSource,
    output: JobSourceRunOutput
  ) => { ok: boolean; message?: string };
  setCardState: (cardId: string, state: CardState) => { ok: boolean; message?: string };
  exportSnapshot: () => { ok: boolean; message?: string };
  importSnapshot: (json: string) => { ok: boolean; message?: string };
  resetToSeed: () => { ok: boolean; message?: string };
  resetToClean: () => { ok: boolean; message?: string };
  setMainQuest: (cardId: string) => { ok: boolean; message?: string };
  submitCreateCard: (input: CreateCardInput) => { ok: boolean; message?: string; cardId?: string };
  dismissDemoTriage: () => void;
  saveChatSummary: (summary: HarnessChatSummary) => void;
  deleteChatSummary: (summaryId: string) => void;
  saveMemoryItem: (item: HarnessMemoryItem) => void;
  deleteMemoryItem: (itemId: string) => void;
  updateMemoryItem: (item: HarnessMemoryItem) => void;
  toggleMemoryItemActive: (itemId: string) => void;
  saveProjectForCard: (input: HarnessProjectUpsertInput) => { ok: boolean; message?: string };
  clearProjectForCard: (cardId: string) => { ok: boolean; message?: string };
  createAgentSessionForCard: (
    input: HarnessAgentSessionCreateInput
  ) => { ok: boolean; message?: string; sessionId?: string };
  updateAgentSession: (
    sessionId: string,
    patch: HarnessAgentSessionUpdateInput
  ) => { ok: boolean; message?: string };
  completeAgentSession: (
    sessionId: string,
    input?: HarnessAgentSessionCompleteInput
  ) => { ok: boolean; message?: string };
  logResumeExportForCard: (
    cardId: string,
    options?: { filename?: string }
  ) => { ok: boolean; message?: string };
  deleteAgentSession: (sessionId: string) => { ok: boolean; message?: string };
  createFeatureSprintPlanForCard: (
    input: FeatureSprintPlanCreateInput
  ) => { ok: boolean; message?: string; planId?: string };
  updateFeatureSprintPlan: (
    planId: string,
    patch: FeatureSprintPlanUpdateInput
  ) => { ok: boolean; message?: string };
  updateFeatureSprintStep: (
    planId: string,
    stepId: string,
    patch: FeatureSprintStepUpdateInput
  ) => { ok: boolean; message?: string };
  advanceFeatureSprintStep: (
    planId: string,
    stepId: string
  ) => { ok: boolean; message?: string };
  adoptNextSliceProposalForPlan: (planId: string) => { ok: boolean; message?: string };
  completeFeatureSprintPlan: (
    planId: string,
    input?: { proofText?: string }
  ) => { ok: boolean; message?: string };
  deleteFeatureSprintPlan: (planId: string) => { ok: boolean; message?: string };
  importFeatureSprintPlanForCard: (
    cardId: string,
    text: string
  ) => { ok: boolean; message?: string; planId?: string };
  saveFeatureSpecForCard: (
    cardId: string,
    input: FeatureSpecSaveInput
  ) => { ok: boolean; message?: string; planId?: string };
  approveFeatureSpecForPlan: (planId: string) => { ok: boolean; message?: string; planId?: string };
  importFeatureReviewVerdictForPlan: (
    planId: string,
    text: string,
    stepId?: string
  ) => { ok: boolean; message?: string };
  importFeaturePromptLocalizationForPlan: (
    planId: string,
    text: string,
    stepId?: string
  ) => { ok: boolean; message?: string };
  importFeaturePromptAuditForPlan: (
    planId: string,
    text: string,
    stepId?: string
  ) => { ok: boolean; message?: string };
  importFeatureSpecUpdateForPlan: (
    planId: string,
    text: string,
    stepId?: string
  ) => { ok: boolean; message?: string };
  normalizeImplementationProofForPlan: (
    planId: string,
    stepId?: string
  ) => { ok: boolean; message?: string };
  applyFeatureSprintLegalActionForPlan: (
    input: ApplyFeatureSprintLegalActionInput
  ) => {
    ok: boolean;
    message?: string;
    next?: HarnessFeatureSprintNextLegalAction;
    idempotent?: boolean;
    plan?: import("../core/types").HarnessFeatureSprintPlan;
    data?: LifeHarnessData;
  };
  adoptSavedFeatureSpecAsClarifiedDraftForPlan: (planId: string) => {
    ok: boolean;
    message?: string;
    next?: HarnessFeatureSprintNextLegalAction;
    plan?: import("../core/types").HarnessFeatureSprintPlan;
    data?: LifeHarnessData;
  };
  applyClarificationAnswersForPlan: (input: {
    planId: string;
    actionId: string;
    stateRevision: number;
    answers: Array<{ questionId: string; answer: string }>;
  }) => {
    ok: boolean;
    message?: string;
    next?: HarnessFeatureSprintNextLegalAction;
    plan?: import("../core/types").HarnessFeatureSprintPlan;
    data?: LifeHarnessData;
  };
  claimFeatureSprintExecutionAttempt: (input: ClaimFeatureSprintExecutionAttemptInput) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
    existingAttempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
  };
  markFeatureSprintExecutionAttemptLaunching: (attemptId: string) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
  };
  markFeatureSprintExecutionAttemptRunning: (attemptId: string) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
  };
  attachFeatureSprintExecutionAttemptResponse: (
    attemptId: string,
    response: FeatureSprintRunnerResponse,
    options?: { runnerRunId?: string; historyRunId?: string }
  ) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
    preservedRecoveredSuccess?: boolean;
  };
  applyRecoveredFeatureSprintRunnerStatus: (
    attemptId: string,
    statusAttemptId: string,
    response: FeatureSprintRunnerResponse,
    options?: { runnerRunId?: string }
  ) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
    historyRunId?: string;
    historyRepaired?: boolean;
    historyCreated?: boolean;
    transportLossRepaired?: boolean;
    historyRepairSkipped?: string;
    identityConflict?: boolean;
  };
  markFeatureSprintExecutionAttemptAmbiguous: (attemptId: string, reason: string) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
  };
  abandonFeatureSprintExecutionAttempt: (attemptId: string) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
  };
  reconcileFeatureSprintExecutionAttempt: (attemptId: string) => {
    ok: boolean;
    message?: string;
    attempt?: import("../core/types").HarnessFeatureSprintExecutionAttempt;
    data?: LifeHarnessData;
  };
  createFeatureSprintRunnerRun: (
    input: FeatureSprintRunnerRunCreateInput
  ) => { ok: boolean; message?: string; runId?: string; safetyBlocked?: boolean };
  completeFeatureSprintRunnerRun: (
    runId: string,
    response: FeatureSprintRunnerResponse
  ) => { ok: boolean; message?: string; preservedRecoveredSuccess?: boolean };
  markMostRecentFeatureSprintRunnerRunImported: (
    filter: FeatureSprintRunnerRunImportMarkFilter
  ) => { ok: boolean; message?: string; runId?: string };
  markReviewRunnerRunImportedForVerdict: (
    input: ReviewRunnerRunImportMarkInput
  ) => { ok: boolean; message?: string; runId?: string };
  markFeatureSprintRunnerRunWorktreeCleanup: (
    runId: string,
    response: FeatureSprintWorktreeCleanupResponse
  ) => { ok: boolean; message?: string };
  confirmAssistantAction: (
    action: AssistantProposedAction
  ) => { ok: boolean; message?: string };
  isBatchRunning: boolean;
  batchRunProgress: BatchRunProgress | null;
  runOneJobSource: (
    sourceId: string
  ) => Promise<{ ok: boolean; message?: string; outcome?: SourceRunOutcome; runnerUnreachable?: boolean }>;
  runDueJobSources: () => Promise<{ ok: boolean; message: string; summary: RunBatchSummary }>;
  runHealthyJobSources: () => Promise<{ ok: boolean; message: string; summary: RunBatchSummary }>;
  runAllEnabledJobSources: () => Promise<{ ok: boolean; message: string; summary: RunBatchSummary }>;
  runFitFinder: () => Promise<FitFinderResult>;
  setJobSourcePackMode: (mode: JobSourcePack) => void;
  dismissStarterSourceAnnouncement: () => void;
  /** Browser-safe orchestration state port (persist-before-commit). */
  featureSprintOrchestrationStatePort: import("./lifeHarness/featureSprintOrchestrationStatePort").FeatureSprintOrchestrationStatePort;
}

const LifeHarnessContext = createContext<LifeHarnessContextValue | undefined>(undefined);

function patchSourceRunning(state: LifeHarnessData, sourceId: string): LifeHarnessData {
  return {
    ...state,
    jobSources: state.jobSources.map((source) =>
      source.id === sourceId
        ? { ...source, runStatus: "running" as const, lastRunMessage: "Running..." }
        : source
    )
  };
}

function outcomeFromRun(source: JobSource, result: ReturnType<typeof applyRunJobSourceResult>): SourceRunOutcome {
  const run = result.state.jobSourceRuns[0];
  const createdCandidates = run?.createdCandidateIds.length ?? 0;
  const errors = run?.errors ?? [];
  return {
    sourceId: source.id,
    sourceName: source.name,
    ok: result.ok,
    weakPass: result.ok && createdCandidates === 0 && errors.length === 0,
    createdCandidates,
    skippedDuplicates: run?.skippedDuplicates ?? 0,
    errors,
    message: result.message ?? run?.message ?? "Source run recorded."
  };
}

function createInitialState(): LifeHarnessData {
  const loaded = loadPersistedState();
  if (loaded) {
    return applyAppSessionStart(loaded, new Date());
  }
  return applyAppSessionStart(createCleanBootstrapState(nowIso()), new Date());
}

function lifeHarnessReducer(state: LifeHarnessData, action: LifeHarnessAction): LifeHarnessData {
  switch (action.type) {
    case "app_session_started":
      return applyAppSessionStart(state, new Date());
    case "pounce": {
      const result = applyPounce(state);
      return result.ok ? result.state : state;
    }
    case "mvd_completed": {
      const result = applyMvd(state);
      return result.ok ? result.state : state;
    }
    case "salvage_completed": {
      const result = applySalvage(state, action.optionLabel);
      return result.ok ? result.state : state;
    }
    case "quick_capture_applied":
      return action.state;
    case "card_state_applied":
      return action.state;
    case "main_quest_applied":
      return action.state;
    case "create_card_applied":
      return action.state;
    case "demo_triage_dismissed":
      return action.state;
    case "career_intake_applied":
      return action.state;
    case "job_candidate_intake_applied":
    case "job_candidate_updated":
    case "job_source_updated":
    case "state_replaced":
      return action.state;
    case "save_chat_summary":
      return applySaveChatSummary(state, action.summary);
    case "delete_chat_summary":
      return applyDeleteChatSummary(state, action.summaryId);
    case "save_memory_item":
      return applySaveMemoryItem(state, action.item);
    case "delete_memory_item":
      return applyDeleteMemoryItem(state, action.itemId);
    case "update_memory_item":
      return applyUpdateMemoryItem(state, action.item);
    case "toggle_memory_item_active":
      return applyToggleMemoryItemActive(state, action.itemId);
    case "save_project": {
      const result = applyUpsertProjectForCard(state, action.input);
      return result.ok ? result.state : state;
    }
    case "delete_project":
      return applyDeleteProjectForCard(state, action.cardId);
    case "create_agent_session": {
      const result = applyCreateAgentSessionForCard(state, action.input);
      return result.ok ? result.state : state;
    }
    case "update_agent_session": {
      const result = applyUpdateAgentSession(state, action.sessionId, action.patch);
      return result.ok ? result.state : state;
    }
    case "complete_agent_session":
      return applyCompleteAgentSessionWithEvidence(state, action.sessionId, action.input).state;
    case "delete_agent_session":
      return applyDeleteAgentSession(state, action.sessionId);
    case "create_feature_sprint_plan":
      return applyCreateFeatureSprintPlanForCard(state, action.input);
    case "update_feature_sprint_plan":
      return applyUpdateFeatureSprintPlan(state, action.planId, action.patch);
    case "update_feature_sprint_step":
      return applyUpdateFeatureSprintStep(
        state,
        action.planId,
        action.stepId,
        action.patch
      );
    case "advance_feature_sprint_step":
      return applyAdvanceFeatureSprintStep(state, action.planId, action.stepId);
    case "complete_feature_sprint_plan":
      return applyCompleteFeatureSprintPlan(state, action.planId, action.input);
    case "delete_feature_sprint_plan":
      return applyDeleteFeatureSprintPlan(state, action.planId);
    default:
      return state;
  }
}

function downloadJsonOnWeb(json: string): boolean {
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return false;
  }

  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `life-harness-snapshot-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
  return true;
}

export function LifeHarnessProvider({ children }: PropsWithChildren) {
  const [state, dispatch] = useReducer(lifeHarnessReducer, undefined, createInitialState);
  const stateRef = useRef(state);
  const skipInitialSaveRef = useRef(true);
  const persistenceAvailable = localStorageAdapter.isAvailable();
  const persistenceCoordinatorRef = useRef(
    createLifeHarnessPersistenceCoordinator({
      getLatestState: () => stateRef.current,
      setLatestState: (next) => {
        stateRef.current = next;
      }
    })
  );
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [batchRunProgress, setBatchRunProgress] = useState<BatchRunProgress | null>(null);
  const [runJobSource] = useRunJobSourceMutation();

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    if (skipInitialSaveRef.current) {
      skipInitialSaveRef.current = false;
      return;
    }
    persistenceCoordinatorRef.current.scheduleAutosave(LIFE_HARNESS_AUTOSAVE_DEBOUNCE_MS);
    return () => persistenceCoordinatorRef.current.cancelPendingAutosave();
  }, [state]);

  const pounce = useCallback(() => {
    if (state.dailyState.pounceStarted) {
      return { ok: false, message: "Pounce already logged this session." };
    }
    dispatch({ type: "pounce" });
    return { ok: true, message: withProofSuffix("+10 XP · Career pounce logged", true) };
  }, [state.dailyState.pounceStarted]);

  const completeMinimumViableDay = useCallback(() => {
    if (state.dailyState.minimumViableDayCompleted) {
      return { ok: false, message: "Minimum viable day already logged this session." };
    }
    dispatch({ type: "mvd_completed" });
    return { ok: true, message: withProofSuffix("+30 XP · Day preserved", true) };
  }, [state.dailyState.minimumViableDayCompleted]);

  const completeSalvage = useCallback(
    (optionLabel: string) => {
      if (state.dailyState.salvageCompleted) {
        return { ok: false, message: "Salvage already logged this session." };
      }
      dispatch({ type: "salvage_completed", optionLabel });
      return { ok: true, message: withProofSuffix("+30 XP · Salvage logged", true) };
    },
    [state.dailyState.salvageCompleted]
  );

  const submitQuickCapture = useCallback(
    (rawText: string) => {
      const result = applyQuickCapture(state, rawText);
      if (result.ok) {
        dispatch({ type: "quick_capture_applied", state: result.state });
      }
      return {
        ok: result.ok,
        message: result.message,
        suggestedCardState: result.suggestedCardState
      };
    },
    [state]
  );

  const submitCareerIntake = useCallback(
    (input: CareerIntakeInput) => {
      const result = applyCareerIntake(state, input);
      if (result.ok) {
        dispatch({ type: "career_intake_applied", state: result.state });
        return {
          ok: true,
          message: result.message,
          cardId: result.cardId,
          suggestedCardState: result.suggestedCardState
        };
      }
      return { ok: false, message: result.message };
    },
    [state]
  );

  const submitJobCandidateIntake = useCallback(
    (input: JobCandidateIntakeInput) => {
      const result = applyJobCandidateIntake(state, input);
      if (result.ok) {
        dispatch({ type: "job_candidate_intake_applied", state: result.state });
        return { ok: true, message: result.message, candidateId: result.candidateId };
      }
      return { ok: false, message: result.message };
    },
    [state]
  );

  const saveJobCandidateAction = useCallback(
    (candidateId: string) => {
      const result = applySaveJobCandidate(state, candidateId);
      if (result.ok) {
        dispatch({ type: "job_candidate_updated", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const dismissJobCandidateAction = useCallback(
    (candidateId: string) => {
      const result = applyDismissJobCandidate(state, candidateId);
      if (result.ok) {
        dispatch({ type: "job_candidate_updated", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const approveJobCandidateAction = useCallback(
    (candidateId: string) => {
      const result = applyApproveJobCandidate(state, candidateId);
      if (result.ok) {
        dispatch({ type: "job_candidate_updated", state: result.state });
        const cardHref =
          result.cardId != null
            ? buildPostApproveApplicationHref(
                result.state.cards,
                result.state.resumeModules,
                result.cardId
              )
            : undefined;
        return {
          ok: true,
          message: result.message,
          cardId: result.cardId,
          candidateId: result.candidateId,
          cardHref
        };
      }
      return { ok: false, message: result.message };
    },
    [state]
  );

  const backfillResumeDraftPacketAction = useCallback(
    (cardId: string) => {
      const result = applyBackfillResumeDraftPacket(state, cardId);
      if (result.ok) {
        dispatch({ type: "career_intake_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const toggleResumeDraftPacketModuleAction = useCallback(
    (cardId: string, moduleId: string) => {
      const result = applyToggleResumeDraftPacketModule(state, cardId, moduleId);
      if (result.ok) {
        dispatch({ type: "career_intake_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const setResumeDraftPacketModuleForSectionAction = useCallback(
    (cardId: string, section: ResumeModuleSection, moduleId: string) => {
      const result = applySetResumeDraftPacketModuleForSection(state, cardId, section, moduleId);
      if (result.ok) {
        dispatch({ type: "career_intake_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const addDefaultResumeModulesToPacketAction = useCallback(
    (cardId: string) => {
      const result = applyAddDefaultResumeModulesToPacket(state, cardId);
      if (result.ok) {
        dispatch({ type: "career_intake_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const patchResumeModuleAction = useCallback(
    (moduleId: string, patch: ResumeModulePatch) => {
      const result = applyPatchResumeModule(state, moduleId, patch);
      if (result.ok) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const importCareerSourcePack = useCallback(
    (json: string) => {
      const result = applyImportCareerSourcePack(state, json);
      if (result.ok) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const clearCareerSourcePack = useCallback(
    () => {
      const result = applyClearCareerSourcePack(state);
      if (result.ok) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const addJobSourceAction = useCallback(
    (input: JobSourceInput) => {
      const result = applyAddJobSource(state, input);
      if (result.ok) {
        dispatch({ type: "job_source_updated", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const saveJobSourceFromSetup = useCallback(
    (input: JobSourceInput, previewOutput?: JobSourceRunOutput, importPreview?: boolean) => {
      const result =
        importPreview && previewOutput
          ? applySaveJobSourceWithOptionalImport(state, input, previewOutput)
          : applyAddJobSource(state, input);
      if (result.ok) {
        dispatch({ type: "job_source_updated", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const updateJobSourceAction = useCallback(
    (sourceId: string, patch: JobSourcePatch) => {
      const result = applyUpdateJobSource(state, sourceId, patch);
      if (result.ok) {
        dispatch({ type: "job_source_updated", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const recordJobSourceRunAction = useCallback(
    (source: JobSource, output: JobSourceRunOutput) => {
      const result = applyRunJobSourceResult(state, output);
      dispatch({ type: "job_source_updated", state: result.state });
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const setCardState = useCallback(
    (cardId: string, newState: CardState) => {
      const result = applyCardStateChange(state, cardId, newState);
      if (result.ok) {
        dispatch({ type: "card_state_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const exportSnapshot = useCallback(() => {
    const json = serializeEnvelope(state);
    const downloaded = downloadJsonOnWeb(json);
    if (downloaded) {
      return { ok: true, message: "Snapshot downloaded." };
    }
    return {
      ok: true,
      message: persistenceAvailable
        ? "Snapshot ready (download not supported on this platform)."
        : "Snapshot JSON prepared (local persistence unavailable on this platform)."
    };
  }, [state, persistenceAvailable]);

  const importSnapshot = useCallback((json: string) => {
    const result = parseImportJson(json);
    if (!result.ok || !result.data) {
      return { ok: false, message: result.error ?? "Import failed." };
    }
    dispatch({ type: "state_replaced", state: result.data });
    return { ok: true, message: "Snapshot imported." };
  }, []);

  const resetToSeed = useCallback(() => {
    clearPersistedState();
    dispatch({ type: "state_replaced", state: createSeedState(nowIso()) });
    return { ok: true, message: "Restored demo seed board." };
  }, []);

  const resetToClean = useCallback(() => {
    clearPersistedState();
    dispatch({
      type: "state_replaced",
      state: applyAppSessionStart(createCleanBootstrapState(nowIso()), new Date())
    });
    return { ok: true, message: "Reset to clean board." };
  }, []);

  const setMainQuest = useCallback(
    (cardId: string) => {
      const result = applySetMainQuest(state, cardId);
      if (result.ok) {
        dispatch({ type: "main_quest_applied", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    [state]
  );

  const submitCreateCard = useCallback(
    (input: CreateCardInput) => {
      const result = applyCreateCard(state, input);
      if (result.ok) {
        dispatch({ type: "create_card_applied", state: result.state });
        return { ok: true, message: result.message, cardId: result.cardId };
      }
      return { ok: false, message: result.message };
    },
    [state]
  );

  const dismissDemoTriage = useCallback(() => {
    dispatch({
      type: "demo_triage_dismissed",
      state: applyDismissDemoTriageAction(state, nowIso())
    });
  }, [state]);

  const saveChatSummary = useCallback((summary: HarnessChatSummary) => {
    dispatch({ type: "save_chat_summary", summary });
  }, []);

  const deleteChatSummary = useCallback((summaryId: string) => {
    dispatch({ type: "delete_chat_summary", summaryId });
  }, []);

  const saveMemoryItem = useCallback((item: HarnessMemoryItem) => {
    dispatch({ type: "save_memory_item", item });
  }, []);

  const deleteMemoryItem = useCallback((itemId: string) => {
    dispatch({ type: "delete_memory_item", itemId });
  }, []);

  const updateMemoryItem = useCallback((item: HarnessMemoryItem) => {
    dispatch({ type: "update_memory_item", item });
  }, []);

  const toggleMemoryItemActive = useCallback((itemId: string) => {
    dispatch({ type: "toggle_memory_item_active", itemId });
  }, []);

  const saveProjectForCard = useCallback((input: HarnessProjectUpsertInput) => {
    const card = stateRef.current.cards.find((item) => item.id === input.cardId);
    if (!card) {
      return { ok: false, message: `Card not found: ${input.cardId}` };
    }
    dispatch({ type: "save_project", input });
    return { ok: true, message: "Project metadata saved." };
  }, []);

  const clearProjectForCard = useCallback((cardId: string) => {
    dispatch({ type: "delete_project", cardId });
    return { ok: true, message: "Project metadata cleared." };
  }, []);

  const createAgentSessionForCard = useCallback((input: HarnessAgentSessionCreateInput) => {
    const card = stateRef.current.cards.find((item) => item.id === input.cardId);
    if (!card) {
      return { ok: false, message: `Card not found: ${input.cardId}` };
    }
    const result = applyCreateAgentSessionForCard(stateRef.current, input);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Agent session saved.", sessionId: result.sessionId };
  }, []);

  const updateAgentSession = useCallback(
    (sessionId: string, patch: HarnessAgentSessionUpdateInput) => {
      const existing = stateRef.current.agentSessions.find((session) => session.id === sessionId);
      if (!existing) {
        return { ok: false, message: "Session not found." };
      }
      const result = applyUpdateAgentSession(stateRef.current, sessionId, patch);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Agent session updated." };
    },
    []
  );

  const completeAgentSession = useCallback(
    (sessionId: string, input: HarnessAgentSessionCompleteInput = {}) => {
      const existing = stateRef.current.agentSessions.find((session) => session.id === sessionId);
      if (!existing) {
        return { ok: false, message: "Session not found." };
      }
      const result = applyCompleteAgentSessionWithEvidence(stateRef.current, sessionId, input);
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: result.ok, message: result.message };
    },
    []
  );

  const logResumeExportForCard = useCallback(
    (cardId: string, options?: { filename?: string }) => {
      const result = applyResumeExportedForCard(stateRef.current, cardId, options);
      if (result.ok) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return { ok: result.ok, message: result.message };
    },
    []
  );

  const deleteAgentSession = useCallback((sessionId: string) => {
    const existing = stateRef.current.agentSessions.find((session) => session.id === sessionId);
    if (!existing) {
      return { ok: false, message: "Session not found." };
    }
    dispatch({ type: "delete_agent_session", sessionId });
    return { ok: true, message: "Agent session deleted." };
  }, []);

  const createFeatureSprintPlanForCardAction = useCallback(
    (input: FeatureSprintPlanCreateInput) => {
      const result = createFeatureSprintPlanForCard(stateRef.current, input);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Feature sprint plan created.", planId: result.planId };
    },
    []
  );

  const updateFeatureSprintPlanAction = useCallback(
    (planId: string, patch: FeatureSprintPlanUpdateInput) => {
      const result = updateFeatureSprintPlan(stateRef.current, planId, patch);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Feature sprint plan updated." };
    },
    []
  );

  const updateFeatureSprintStepAction = useCallback(
    (planId: string, stepId: string, patch: FeatureSprintStepUpdateInput) => {
      const existing = stateRef.current.featureSprintPlans.find((plan) => plan.id === planId);
      if (!existing) {
        return { ok: false, message: "Plan not found." };
      }
      dispatch({ type: "update_feature_sprint_step", planId, stepId, patch });
      return { ok: true, message: "Feature sprint step updated." };
    },
    []
  );

  const advanceFeatureSprintStepAction = useCallback((planId: string, stepId: string) => {
    const result = advanceFeatureSprintStep(stateRef.current, planId, stepId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Feature sprint step advanced." };
  }, []);

  const adoptNextSliceProposalForPlanAction = useCallback((planId: string) => {
    const result = adoptNextSliceProposalForPlan(stateRef.current, planId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Next slice adopted as the current slice." };
  }, []);

  const completeFeatureSprintPlanAction = useCallback(
    (planId: string, input?: { proofText?: string }) => {
      const existing = stateRef.current.featureSprintPlans.find((plan) => plan.id === planId);
      if (!existing) {
        return { ok: false, message: "Plan not found." };
      }
      const hadEvidence = !!(existing.evidenceLogId || existing.evidenceProofItemId);
      dispatch({ type: "complete_feature_sprint_plan", planId, input });
      return {
        ok: true,
        message: hadEvidence ? "Feature sprint marked complete." : "Feature sprint complete · Proof updated."
      };
    },
    []
  );

  const deleteFeatureSprintPlanAction = useCallback((planId: string) => {
    const result = deleteFeatureSprintPlan(stateRef.current, planId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Feature sprint plan deleted." };
  }, []);

  const importFeatureSprintPlanForCardAction = useCallback((cardId: string, text: string) => {
    const result = importFeatureSprintPlanFromText(stateRef.current, cardId, text);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Feature sprint plan imported.", planId: result.planId };
  }, []);

  const saveFeatureSpecForCardAction = useCallback((cardId: string, input: FeatureSpecSaveInput) => {
    const result = saveFeatureSpecForCard(stateRef.current, cardId, input);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Feature spec saved.", planId: result.planId };
  }, []);

  const approveFeatureSpecForPlanAction = useCallback((planId: string) => {
    const result = approveFeatureSpecForPlan(stateRef.current, planId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.state });
    return { ok: true, message: "Feature spec approved.", planId: result.planId };
  }, []);

  const importFeatureReviewVerdictForPlanAction = useCallback(
    (planId: string, text: string, stepId?: string) => {
      const result = importFeatureReviewVerdictFromText(
        stateRef.current,
        planId,
        text,
        stepId
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Review verdict imported." };
    },
    []
  );

  const importFeaturePromptLocalizationForPlanAction = useCallback(
    (planId: string, text: string, stepId?: string) => {
      const result = importFeaturePromptLocalizationFromText(
        stateRef.current,
        planId,
        text,
        stepId
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Localization imported." };
    },
    []
  );

  const importFeaturePromptAuditForPlanAction = useCallback(
    (planId: string, text: string, stepId?: string) => {
      const result = importFeaturePromptAuditFromText(
        stateRef.current,
        planId,
        text,
        stepId
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Prompt audit imported." };
    },
    []
  );

  const importFeatureSpecUpdateForPlanAction = useCallback(
    (planId: string, text: string, stepId?: string) => {
      const result = importFeatureSpecUpdateFromText(
        stateRef.current,
        planId,
        text,
        stepId
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Spec update imported." };
    },
    []
  );

  const normalizeImplementationProofForPlanAction = useCallback(
    (planId: string, stepId?: string) => {
      const result = normalizeImplementationProofForStep(
        stateRef.current,
        planId,
        stepId
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Implementation proof normalized for review." };
    },
    []
  );

  const applyFeatureSprintLegalActionForPlanAction = useCallback(
    (input: ApplyFeatureSprintLegalActionInput) => {
      const result = applyFeatureSprintLegalAction(stateRef.current, input);
      if (result.ok) {
        stateRef.current = result.state;
        dispatch({ type: "state_replaced", state: result.state });
        const plan = result.state.featureSprintPlans.find((item) => item.id === input.planId);
        return {
          ok: true,
          message: result.audit.reason,
          next: result.next,
          idempotent: result.idempotent,
          plan,
          data: result.state
        };
      }

      let nextState = stateRef.current;
      if (result.audit) {
        nextState = mergeFeatureSprintActionAuditEntry(nextState, input.planId, result.audit);
        if (nextState !== stateRef.current) {
          stateRef.current = nextState;
          dispatch({ type: "state_replaced", state: nextState });
        }
      }

      return {
        ok: false,
        message: formatFeatureSprintLegalActionFailure(result.error, result.holdReason),
        next: result.next
      };
    },
    []
  );

  const adoptSavedFeatureSpecAsClarifiedDraftForPlanAction = useCallback((planId: string) => {
    const result = adoptSavedFeatureSpecAsClarifiedDraft(stateRef.current, planId);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    stateRef.current = result.state;
    dispatch({ type: "state_replaced", state: result.state });
    return {
      ok: true,
      message: result.message,
      next: result.next,
      plan: result.plan,
      data: result.state
    };
  }, []);

  const applyClarificationAnswersForPlanAction = useCallback(
    (input: {
      planId: string;
      actionId: string;
      stateRevision: number;
      answers: Array<{ questionId: string; answer: string }>;
    }) => {
      const result = applyClarificationAnswersForPlan(stateRef.current, input);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return {
        ok: true,
        message: result.message,
        next: result.next,
        plan: result.plan,
        data: result.state
      };
    },
    []
  );

  const flushPersistedState = useCallback((next: LifeHarnessData): boolean => {
    return persistenceCoordinatorRef.current.flushSync(next);
  }, []);

  const featureSprintOrchestrationStatePort = useMemo(
    (): FeatureSprintOrchestrationStatePort =>
      createFeatureSprintUiOrchestrationStatePort({
        getState: () => stateRef.current,
        persistSync: (next) => {
          persistenceCoordinatorRef.current.cancelPendingAutosave();
          return persistLifeHarnessDataSync(next, localStorageAdapter, savePersistedState);
        },
        commitState: (next) => {
          persistenceCoordinatorRef.current.setLatestState(next);
          stateRef.current = next;
          dispatch({ type: "state_replaced", state: next });
        },
        cancelPendingAutosave: () => persistenceCoordinatorRef.current.cancelPendingAutosave()
      }),
    []
  );

  const claimFeatureSprintExecutionAttemptAction = useCallback(
    (input: ClaimFeatureSprintExecutionAttemptInput) => {
      const result = claimFeatureSprintExecutionAttempt(stateRef.current, input);
      if (!result.ok) {
        return {
          ok: false,
          message: result.error,
          existingAttempt: result.existingAttempt
        };
      }
      // Claim must hit durable storage before any runner call.
      if (!flushPersistedState(result.state)) {
        return {
          ok: false,
          message: localStorageAdapter.isAvailable()
            ? "Could not persist execution attempt claim before launch."
            : "Durable execution requires local snapshot persistence, which is unavailable on this platform. Launch blocked — this is not a durable claim."
        };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return {
        ok: true,
        message: "Execution attempt claimed.",
        attempt: result.attempt,
        data: result.state
      };
    },
    [flushPersistedState]
  );

  const markFeatureSprintExecutionAttemptLaunchingAction = useCallback(
    (attemptId: string) => {
      const result = markFeatureSprintExecutionAttemptLaunching(stateRef.current, attemptId);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (!flushPersistedState(result.state)) {
        return { ok: false, message: "Could not persist launching attempt state." };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, attempt: result.attempt, data: result.state };
    },
    [flushPersistedState]
  );

  const markFeatureSprintExecutionAttemptRunningAction = useCallback(
    (attemptId: string) => {
      const result = markFeatureSprintExecutionAttemptRunning(stateRef.current, attemptId);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (!flushPersistedState(result.state)) {
        return { ok: false, message: "Could not persist running attempt state." };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, attempt: result.attempt, data: result.state };
    },
    [flushPersistedState]
  );

  const attachFeatureSprintExecutionAttemptResponseAction = useCallback(
    (
      attemptId: string,
      response: FeatureSprintRunnerResponse,
      options?: { runnerRunId?: string; historyRunId?: string }
    ) => {
      const existingAttempt = getFeatureSprintExecutionAttempt(stateRef.current, attemptId);
      if (shouldPreserveRecoveredRunnerSuccess(existingAttempt, response)) {
        return {
          ok: true,
          attempt: existingAttempt,
          data: stateRef.current,
          preservedRecoveredSuccess: true,
          message: "Preserved recovered journaled success over late transport failure."
        };
      }
      const result = attachFeatureSprintExecutionAttemptResponse(
        stateRef.current,
        attemptId,
        response,
        { runnerRunId: options?.runnerRunId }
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      let nextAttempt = result.attempt;
      let nextState = result.state;
      if (options?.historyRunId) {
        nextAttempt = { ...nextAttempt, historyRunId: options.historyRunId };
        nextState = {
          ...nextState,
          featureSprintExecutionAttempts: (nextState.featureSprintExecutionAttempts ?? []).map(
            (row) => (row.attemptId === attemptId ? nextAttempt : row)
          )
        };
      }
      if (!flushPersistedState(nextState)) {
        return { ok: false, message: "Could not persist runner response on execution attempt." };
      }
      stateRef.current = nextState;
      dispatch({ type: "state_replaced", state: nextState });
      return { ok: true, attempt: nextAttempt, data: nextState };
    },
    [flushPersistedState]
  );

  const applyRecoveredFeatureSprintRunnerStatusAction = useCallback(
    (
      attemptId: string,
      statusAttemptId: string,
      response: FeatureSprintRunnerResponse,
      options?: { runnerRunId?: string }
    ) => {
      const result = applyRecoveredFeatureSprintRunnerStatus(stateRef.current, {
        attemptId,
        statusAttemptId,
        result: response,
        runnerRunId: options?.runnerRunId
      });
      if (!result.ok) {
        return {
          ok: false,
          message: result.error,
          identityConflict: result.identityConflict
        };
      }
      // Sync before flush/dispatch so same-tick resume/normalize reads reconciled history.
      stateRef.current = result.state;
      if (!flushPersistedState(result.state)) {
        return {
          ok: false,
          message: "Could not persist recovered runner status and history repair."
        };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return {
        ok: true,
        attempt: result.attempt,
        data: result.state,
        historyRunId: result.historyRunId,
        historyRepaired: result.historyRepaired,
        historyCreated: result.historyCreated,
        transportLossRepaired: result.transportLossRepaired,
        historyRepairSkipped: result.historyRepairSkipped,
        message: result.historyRepairSkipped
      };
    },
    [flushPersistedState]
  );

  const markFeatureSprintExecutionAttemptAmbiguousAction = useCallback(
    (attemptId: string, reason: string) => {
      const result = markFeatureSprintExecutionAttemptAmbiguous(
        stateRef.current,
        attemptId,
        reason
      );
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (!flushPersistedState(result.state)) {
        return { ok: false, message: "Could not persist ambiguous attempt state." };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, attempt: result.attempt, data: result.state };
    },
    [flushPersistedState]
  );

  const abandonFeatureSprintExecutionAttemptAction = useCallback(
    (attemptId: string) => {
      const result = abandonFeatureSprintExecutionAttempt(stateRef.current, attemptId);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (!flushPersistedState(result.state)) {
        return { ok: false, message: "Could not persist abandoned attempt state." };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, attempt: result.attempt, data: result.state };
    },
    [flushPersistedState]
  );

  const reconcileFeatureSprintExecutionAttemptAction = useCallback(
    (attemptId: string) => {
      const result = reconcileFeatureSprintExecutionAttempt(stateRef.current, attemptId);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (!flushPersistedState(result.state)) {
        return { ok: false, message: "Could not persist reconciled attempt state." };
      }
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, attempt: result.attempt, data: result.state };
    },
    [flushPersistedState]
  );

  const createFeatureSprintRunnerRunAction = useCallback(
    (input: FeatureSprintRunnerRunCreateInput) => {
      const result = createFeatureSprintRunnerRun(stateRef.current, input);
      if (!result.ok) {
        return { ok: false, message: result.error, safetyBlocked: result.safetyBlocked };
      }
      // Sync before dispatch so same-tick durable attempt transitions (mark-running)
      // cannot read a stale stateRef and erase the new history row.
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Runner history started.", runId: result.runId };
    },
    []
  );

  const completeFeatureSprintRunnerRunAction = useCallback(
    (runId: string, response: FeatureSprintRunnerResponse) => {
      const existing = stateRef.current.featureSprintRunnerRuns.find((run) => run.id === runId);
      if (shouldPreserveSucceededRunnerHistory(existing, response)) {
        return {
          ok: true,
          message: "Preserved recovered runner history over late transport failure.",
          preservedRecoveredSuccess: true
        };
      }
      const result = completeFeatureSprintRunnerRun(stateRef.current, runId, response);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      // Sync before dispatch so same-tick attach/reconcile cannot wipe completed evidence.
      stateRef.current = result.state;
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: "Runner history updated." };
    },
    []
  );

  const markMostRecentFeatureSprintRunnerRunImportedAction = useCallback(
    (filter: FeatureSprintRunnerRunImportMarkFilter) => {
      const result = markMostRecentFeatureSprintRunnerRunImported(stateRef.current, filter);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (result.runId) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return {
        ok: true,
        message: result.runId ? "Runner output marked imported." : "No matching runner run to mark.",
        runId: result.runId
      };
    },
    []
  );

  const markReviewRunnerRunImportedForVerdictAction = useCallback(
    (input: ReviewRunnerRunImportMarkInput) => {
      const result = markReviewRunnerRunImportedForVerdict(stateRef.current, input);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      if (result.runId) {
        dispatch({ type: "state_replaced", state: result.state });
      }
      return {
        ok: true,
        message: result.runId ? "Runner output marked imported." : "No matching runner run to mark.",
        runId: result.runId
      };
    },
    []
  );

  const markFeatureSprintRunnerRunWorktreeCleanupAction = useCallback(
    (runId: string, response: FeatureSprintWorktreeCleanupResponse) => {
      const result = markFeatureSprintRunnerRunWorktreeCleanup(stateRef.current, runId, response);
      if (!result.ok) {
        return { ok: false, message: result.error };
      }
      dispatch({ type: "state_replaced", state: result.state });
      return { ok: true, message: response.message };
    },
    []
  );

  const confirmAssistantAction = useCallback((action: AssistantProposedAction) => {
    const result = applyConfirmedAssistantAction(stateRef.current, action);
    if (!result.ok) {
      return { ok: false, message: result.error };
    }
    dispatch({ type: "state_replaced", state: result.data });
    return { ok: true, message: result.message };
  }, []);

  const runSourceOnState = useCallback(
    async (current: LifeHarnessData, source: JobSource): Promise<{
      state: LifeHarnessData;
      outcome: SourceRunOutcome;
      runnerUnreachable: boolean;
    }> => {
      let next = patchSourceRunning(current, source.id);
      dispatch({ type: "state_replaced", state: next });

      try {
        const output = await runJobSource({
          source,
          existingCandidates: next.jobCandidates,
          resumeModules: next.resumeModules
        }).unwrap();
        const result = applyRunJobSourceResult(next, output);
        next = result.state;
        dispatch({ type: "state_replaced", state: next });
        return {
          state: next,
          outcome: outcomeFromRun(source, result),
          runnerUnreachable: false
        };
      } catch (error) {
        const message = runnerUnreachableMessage(error);
        const result = applyRunJobSourceResult(next, buildFetchErrorRunOutput(source, message));
        next = result.state;
        dispatch({ type: "state_replaced", state: next });
        return {
          state: next,
          outcome: {
            ...outcomeFromRun(source, result),
            runnerUnreachable: isRunnerUnreachableMutationError(error)
          },
          runnerUnreachable: isRunnerUnreachableMutationError(error)
        };
      }
    },
    [runJobSource]
  );

  const runOneJobSource = useCallback(
    async (sourceId: string) => {
      const current = stateRef.current;
      const source = current.jobSources.find((item) => item.id === sourceId);
      if (!source) {
        return { ok: false, message: "Source not found." };
      }

      const guard = canRunJobSource(source);
      if (!guard.ok) {
        return { ok: false, message: guard.reason ?? "Cannot run source." };
      }

      const { outcome, runnerUnreachable } = await runSourceOnState(current, source);
      return {
        ok: outcome.ok,
        message: outcome.message,
        outcome,
        runnerUnreachable
      };
    },
    [runSourceOnState]
  );

  const runSourceBatch = useCallback(
    async (targets: JobSource[]): Promise<RunBatchSummary> => {
      const outcomes: SourceRunOutcome[] = [];
      setIsBatchRunning(true);

      try {
        for (let index = 0; index < targets.length; index += 1) {
          const source = targets[index];
          setBatchRunProgress({
            current: index + 1,
            total: targets.length,
            sourceName: source.name
          });

          const { outcome, runnerUnreachable } = await runSourceOnState(stateRef.current, source);
          outcomes.push(outcome);

          if (runnerUnreachable) {
            break;
          }
        }
      } finally {
        setBatchRunProgress(null);
        setIsBatchRunning(false);
      }

      return buildRunAllSummary(outcomes);
    },
    [runSourceOnState]
  );

  const runDueJobSources = useCallback(async () => {
    const targets = getDueJobSources(stateRef.current.jobSources, new Date());
    if (targets.length === 0) {
      return {
        ok: true,
        message: "No due sources to run.",
        summary: buildRunAllSummary([])
      };
    }

    const summary = await runSourceBatch(targets);
    return {
      ok: summary.failedSources === 0 && !summary.runnerUnreachable,
      message: formatRunBatchNotice(summary),
      summary
    };
  }, [runSourceBatch]);

  const runHealthyJobSources = useCallback(async () => {
    const current = stateRef.current;
    const packMode = current.jobSourcePackMode ?? "core";
    const targets = getHealthyJobSources(
      current.jobSources,
      current.jobSourceRuns,
      current.jobCandidates,
      new Date(),
      { packMode }
    );
    if (targets.length === 0) {
      return {
        ok: true,
        message: HEALTHY_RUN_EMPTY_MESSAGE,
        summary: buildRunAllSummary([])
      };
    }

    const summary = await runSourceBatch(targets);
    return {
      ok: summary.failedSources === 0 && !summary.runnerUnreachable,
      message: formatRunBatchNotice(summary),
      summary
    };
  }, [runSourceBatch]);

  const runAllEnabledJobSources = useCallback(async () => {
    const targets = getRunnableJobSources(stateRef.current.jobSources);
    if (targets.length === 0) {
      return {
        ok: true,
        message: "No enabled runnable sources.",
        summary: buildRunAllSummary([])
      };
    }

    const summary = await runSourceBatch(targets);
    return {
      ok: summary.failedSources === 0 && !summary.runnerUnreachable,
      message: formatRunBatchNotice(summary),
      summary
    };
  }, [runSourceBatch]);

  const setJobSourcePackMode = useCallback(
    (mode: JobSourcePack) => {
      dispatch({
        type: "state_replaced",
        state: {
          ...stateRef.current,
          jobSourcePackMode: mode,
          jobSources: applyPackModeToSources(stateRef.current.jobSources, mode)
        }
      });
    },
    [dispatch]
  );

  const dismissStarterSourceAnnouncement = useCallback(() => {
    dispatch({
      type: "state_replaced",
      state: {
        ...stateRef.current,
        dailyState: {
          ...stateRef.current.dailyState,
          newStarterSourceIds: []
        }
      }
    });
  }, [dispatch]);

  const runFitFinder = useCallback(async (): Promise<FitFinderResult> => {
    const current = stateRef.current;
    const packMode = current.jobSourcePackMode ?? "core";
    const targets = getHealthyJobSources(
      current.jobSources,
      current.jobSourceRuns,
      current.jobCandidates,
      new Date(),
      { packMode }
    );
    if (targets.length === 0) {
      return buildFitFinderResult({
        ok: false,
        createdCandidates: [],
        skippedDuplicates: 0,
        noSourcesMessage: "Add a source first, or paste a job post to score it."
      });
    }

    const beforeIds = new Set(stateRef.current.jobCandidates.map((c) => c.id));
    const summary = await runSourceBatch(targets);

    if (summary.runnerUnreachable) {
      return buildFitFinderResult({
        ok: false,
        runnerUnreachable: true,
        createdCandidates: [],
        skippedDuplicates: summary.skippedDuplicates,
        errors: summary.errors,
        runnerMessage: RUNNER_UNREACHABLE_MESSAGE
      });
    }

    const afterCandidates = stateRef.current.jobCandidates;
    const createdCandidates = afterCandidates.filter((c) => !beforeIds.has(c.id));

    return buildFitFinderResult({
      ok: summary.failedSources === 0,
      createdCandidates,
      skippedDuplicates: summary.skippedDuplicates,
      errors: summary.errors
    });
  }, [runSourceBatch]);

  const value = useMemo(
    () => ({
      ...state,
      persistenceAvailable,
      pounce,
      completeMinimumViableDay,
      completeSalvage,
      submitQuickCapture,
      submitCareerIntake,
      submitJobCandidateIntake,
      saveJobCandidate: saveJobCandidateAction,
      dismissJobCandidate: dismissJobCandidateAction,
      approveJobCandidate: approveJobCandidateAction,
      backfillResumeDraftPacket: backfillResumeDraftPacketAction,
      toggleResumeDraftPacketModule: toggleResumeDraftPacketModuleAction,
      setResumeDraftPacketModuleForSection: setResumeDraftPacketModuleForSectionAction,
      addDefaultResumeModulesToPacket: addDefaultResumeModulesToPacketAction,
      patchResumeModule: patchResumeModuleAction,
      importCareerSourcePack,
      clearCareerSourcePack,
      addJobSource: addJobSourceAction,
      saveJobSourceFromSetup,
      updateJobSource: updateJobSourceAction,
      recordJobSourceRun: recordJobSourceRunAction,
      setCardState,
      exportSnapshot,
      importSnapshot,
      resetToSeed,
      resetToClean,
      setMainQuest,
      submitCreateCard,
      dismissDemoTriage,
      saveChatSummary,
      deleteChatSummary,
      saveMemoryItem,
      deleteMemoryItem,
      updateMemoryItem,
      toggleMemoryItemActive,
      saveProjectForCard,
      clearProjectForCard,
      createAgentSessionForCard,
      updateAgentSession,
      completeAgentSession,
      logResumeExportForCard,
      deleteAgentSession,
      createFeatureSprintPlanForCard: createFeatureSprintPlanForCardAction,
      updateFeatureSprintPlan: updateFeatureSprintPlanAction,
      updateFeatureSprintStep: updateFeatureSprintStepAction,
      advanceFeatureSprintStep: advanceFeatureSprintStepAction,
      adoptNextSliceProposalForPlan: adoptNextSliceProposalForPlanAction,
      completeFeatureSprintPlan: completeFeatureSprintPlanAction,
      deleteFeatureSprintPlan: deleteFeatureSprintPlanAction,
      importFeatureSprintPlanForCard: importFeatureSprintPlanForCardAction,
      saveFeatureSpecForCard: saveFeatureSpecForCardAction,
      approveFeatureSpecForPlan: approveFeatureSpecForPlanAction,
      importFeatureReviewVerdictForPlan: importFeatureReviewVerdictForPlanAction,
      importFeaturePromptLocalizationForPlan: importFeaturePromptLocalizationForPlanAction,
      importFeaturePromptAuditForPlan: importFeaturePromptAuditForPlanAction,
      importFeatureSpecUpdateForPlan: importFeatureSpecUpdateForPlanAction,
      normalizeImplementationProofForPlan: normalizeImplementationProofForPlanAction,
      applyFeatureSprintLegalActionForPlan: applyFeatureSprintLegalActionForPlanAction,
      adoptSavedFeatureSpecAsClarifiedDraftForPlan:
        adoptSavedFeatureSpecAsClarifiedDraftForPlanAction,
      applyClarificationAnswersForPlan: applyClarificationAnswersForPlanAction,
      claimFeatureSprintExecutionAttempt: claimFeatureSprintExecutionAttemptAction,
      markFeatureSprintExecutionAttemptLaunching:
        markFeatureSprintExecutionAttemptLaunchingAction,
      markFeatureSprintExecutionAttemptRunning: markFeatureSprintExecutionAttemptRunningAction,
      attachFeatureSprintExecutionAttemptResponse:
        attachFeatureSprintExecutionAttemptResponseAction,
      applyRecoveredFeatureSprintRunnerStatus: applyRecoveredFeatureSprintRunnerStatusAction,
      markFeatureSprintExecutionAttemptAmbiguous:
        markFeatureSprintExecutionAttemptAmbiguousAction,
      abandonFeatureSprintExecutionAttempt: abandonFeatureSprintExecutionAttemptAction,
      reconcileFeatureSprintExecutionAttempt: reconcileFeatureSprintExecutionAttemptAction,
      createFeatureSprintRunnerRun: createFeatureSprintRunnerRunAction,
      completeFeatureSprintRunnerRun: completeFeatureSprintRunnerRunAction,
      markMostRecentFeatureSprintRunnerRunImported:
        markMostRecentFeatureSprintRunnerRunImportedAction,
      markReviewRunnerRunImportedForVerdict: markReviewRunnerRunImportedForVerdictAction,
      markFeatureSprintRunnerRunWorktreeCleanup:
        markFeatureSprintRunnerRunWorktreeCleanupAction,
      confirmAssistantAction,
      isBatchRunning,
      batchRunProgress,
      runOneJobSource,
      runDueJobSources,
      runHealthyJobSources,
      runAllEnabledJobSources,
      runFitFinder,
      setJobSourcePackMode,
      dismissStarterSourceAnnouncement,
      featureSprintOrchestrationStatePort
    }),
    [
      state,
      persistenceAvailable,
      pounce,
      completeMinimumViableDay,
      completeSalvage,
      submitQuickCapture,
      submitCareerIntake,
      submitJobCandidateIntake,
      saveJobCandidateAction,
      dismissJobCandidateAction,
      approveJobCandidateAction,
      backfillResumeDraftPacketAction,
      toggleResumeDraftPacketModuleAction,
      setResumeDraftPacketModuleForSectionAction,
      addDefaultResumeModulesToPacketAction,
      patchResumeModuleAction,
      importCareerSourcePack,
      clearCareerSourcePack,
      addJobSourceAction,
      saveJobSourceFromSetup,
      updateJobSourceAction,
      recordJobSourceRunAction,
      setCardState,
      exportSnapshot,
      importSnapshot,
      resetToSeed,
      resetToClean,
      setMainQuest,
      submitCreateCard,
      dismissDemoTriage,
      saveChatSummary,
      deleteChatSummary,
      saveMemoryItem,
      deleteMemoryItem,
      updateMemoryItem,
      toggleMemoryItemActive,
      saveProjectForCard,
      clearProjectForCard,
      createAgentSessionForCard,
      updateAgentSession,
      completeAgentSession,
      logResumeExportForCard,
      deleteAgentSession,
      createFeatureSprintPlanForCardAction,
      updateFeatureSprintPlanAction,
      updateFeatureSprintStepAction,
      advanceFeatureSprintStepAction,
      adoptNextSliceProposalForPlanAction,
      completeFeatureSprintPlanAction,
      deleteFeatureSprintPlanAction,
      importFeatureSprintPlanForCardAction,
      saveFeatureSpecForCardAction,
      approveFeatureSpecForPlanAction,
      importFeatureReviewVerdictForPlanAction,
      importFeaturePromptLocalizationForPlanAction,
      importFeaturePromptAuditForPlanAction,
      normalizeImplementationProofForPlanAction,
      applyFeatureSprintLegalActionForPlanAction,
      adoptSavedFeatureSpecAsClarifiedDraftForPlanAction,
      applyClarificationAnswersForPlanAction,
      claimFeatureSprintExecutionAttemptAction,
      markFeatureSprintExecutionAttemptLaunchingAction,
      markFeatureSprintExecutionAttemptRunningAction,
      attachFeatureSprintExecutionAttemptResponseAction,
      applyRecoveredFeatureSprintRunnerStatusAction,
      markFeatureSprintExecutionAttemptAmbiguousAction,
      abandonFeatureSprintExecutionAttemptAction,
      reconcileFeatureSprintExecutionAttemptAction,
      createFeatureSprintRunnerRunAction,
      completeFeatureSprintRunnerRunAction,
      markMostRecentFeatureSprintRunnerRunImportedAction,
      markReviewRunnerRunImportedForVerdictAction,
      markFeatureSprintRunnerRunWorktreeCleanupAction,
      confirmAssistantAction,
      isBatchRunning,
      batchRunProgress,
      runOneJobSource,
      runDueJobSources,
      runHealthyJobSources,
      runAllEnabledJobSources,
      runFitFinder,
      setJobSourcePackMode,
      dismissStarterSourceAnnouncement,
      featureSprintOrchestrationStatePort
    ]
  );

  return <LifeHarnessContext.Provider value={value}>{children}</LifeHarnessContext.Provider>;
}

export function useLifeHarness() {
  const context = useContext(LifeHarnessContext);

  if (!context) {
    throw new Error("useLifeHarness must be used inside LifeHarnessProvider");
  }

  return context;
}

export type { LifeCard, LifeLogEntry, ProofItem, DailyState };
