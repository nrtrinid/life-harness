import { getOpenFeatureSprintExecutionAttemptForPlan } from "../../core/featureSprintExecutionAttempt";
import {
  isKernelManagedFeatureSprintPlan,
  resolveFeatureSprintPlanKernelMode
} from "../../core/featureSprintManualKernelBridge";
import { getNextFeatureSprintLegalAction } from "../../core/featureSprintNextLegalAction";
import { resolvePlanStateRevision } from "../../core/featureSprintTaskContract";
import type { HarnessFeatureSprintNextLegalAction } from "../../core/featureSprintTaskContract";
import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { HarnessFeatureSprintExecutionAttempt, HarnessFeatureSprintPlan } from "../../core/types";
import { parseImportJson, serializeEnvelope } from "../../storage/persistence";
import {
  createFileStorageAdapter,
  diskFingerprintsEqual,
  type DiskFingerprint,
  type FileStorageAdapter
} from "../../storage/fileStorageAdapter";
import {
  createLifeHarnessPersistenceCoordinator,
  type LifeHarnessPersistenceCoordinator
} from "./persistenceCoordinator";

export type HeadlessSessionLoadErrorCode =
  | "missing_state_file"
  | "read_failed"
  | "permission_denied"
  | "malformed_json"
  | "invalid_envelope"
  | "hydration_failed";

export type HeadlessSessionLoadError = {
  code: HeadlessSessionLoadErrorCode;
  message: string;
};

export type HeadlessSessionLoadResult =
  | {
      ok: true;
      stateFile: string;
      diskFingerprint: DiskFingerprint;
    }
  | {
      ok: false;
      stateFile: string;
      error: HeadlessSessionLoadError;
    };

export type HeadlessOpenAttemptSummary = {
  attemptId: string;
  actionId: string;
  status: HarnessFeatureSprintExecutionAttempt["status"];
  profile: string;
} | null;

export type HeadlessNextLegalActionResult =
  | { ok: true; next: HarnessFeatureSprintNextLegalAction }
  | { ok: false; error: string };

export type HeadlessPlanInspectionResult =
  | {
      ok: true;
      planId: string;
      kernelManaged: boolean;
      kernelMode: "kernel_managed" | "legacy_manual";
      stateRevision: number;
      nextLegalAction: HeadlessNextLegalActionResult;
      openAttempt: HeadlessOpenAttemptSummary;
    }
  | { ok: false; code: "plan_not_found"; planId: string; message: string }
  | { ok: false; code: "session_not_loaded"; message: string };

export type HeadlessMutationAccepted = {
  ok: true;
  state: LifeHarnessData;
  metadata?: Record<string, unknown>;
};

export type HeadlessMutationRejected = {
  ok: false;
  reason: string;
  metadata?: Record<string, unknown>;
};

export type HeadlessMutationResult = HeadlessMutationAccepted | HeadlessMutationRejected;

export type HeadlessSessionMutationErrorCode =
  | "session_not_loaded"
  | "mutation_rejected"
  | "mutation_threw"
  | "stale_disk_snapshot"
  | "persist_failed"
  | "invalid_mutation_state";

export type HeadlessSessionMutationResult =
  | {
      ok: true;
      persisted: true;
      state: LifeHarnessData;
      preDiskFingerprint: DiskFingerprint;
      postDiskFingerprint: DiskFingerprint;
      metadata?: Record<string, unknown>;
    }
  | {
      ok: false;
      persisted: false;
      code: HeadlessSessionMutationErrorCode;
      message: string;
      sessionReloaded: boolean;
    };

export type HeadlessSessionFlushResult =
  | { ok: true; persisted: true; postDiskFingerprint: DiskFingerprint }
  | {
      ok: false;
      persisted: false;
      code: "session_not_loaded" | "stale_disk_snapshot" | "persist_failed";
      message: string;
      sessionReloaded: boolean;
    };

export type FeatureSprintHeadlessSession = {
  readonly stateFilePath: string;
  load(): Promise<HeadlessSessionLoadResult>;
  read(): LifeHarnessData | null;
  inspectPlan(planId: string, now?: Date): HeadlessPlanInspectionResult;
  mutate(
    mutation: (data: LifeHarnessData) => HeadlessMutationResult
  ): Promise<HeadlessSessionMutationResult>;
  flush(): Promise<HeadlessSessionFlushResult>;
  reload(): Promise<HeadlessSessionLoadResult>;
};

export type CreateFeatureSprintHeadlessSessionOptions = {
  stateFilePath: string;
  now?: () => Date;
  adapter?: FileStorageAdapter;
  /** Test hook: inject a shared persistence coordinator. */
  coordinator?: LifeHarnessPersistenceCoordinator;
};

function summarizeOpenAttempt(
  attempt: HarnessFeatureSprintExecutionAttempt | undefined
): HeadlessOpenAttemptSummary {
  if (!attempt) {
    return null;
  }
  return {
    attemptId: attempt.attemptId,
    actionId: attempt.actionId,
    status: attempt.status,
    profile: attempt.profile
  };
}

function findPlan(data: LifeHarnessData, planId: string): HarnessFeatureSprintPlan | undefined {
  return data.featureSprintPlans.find((plan) => plan.id === planId);
}

function mapLoadError(
  stateFile: string,
  code: HeadlessSessionLoadErrorCode,
  message: string
): HeadlessSessionLoadResult {
  return {
    ok: false,
    stateFile,
    error: { code, message }
  };
}

function loadFromAdapter(
  adapter: FileStorageAdapter,
  now: Date
): HeadlessSessionLoadResult & { data?: LifeHarnessData } {
  const stateFile = adapter.stateFilePath;
  const rawResult = adapter.loadRawResult();
  if (!rawResult.ok) {
    if (rawResult.code === "missing_file") {
      return mapLoadError(stateFile, "missing_state_file", rawResult.message);
    }
    if (rawResult.code === "permission_denied") {
      return mapLoadError(stateFile, "permission_denied", rawResult.message);
    }
    return mapLoadError(stateFile, "read_failed", rawResult.message);
  }

  const parsed = parseImportJson(rawResult.raw, now);
  if (!parsed.ok) {
    const message = parsed.error ?? "Failed to parse persisted envelope.";
    const code: HeadlessSessionLoadErrorCode = message.includes("Invalid JSON")
      ? "malformed_json"
      : message.includes("Failed to prepare")
        ? "hydration_failed"
        : "invalid_envelope";
    return mapLoadError(stateFile, code, message);
  }
  if (!parsed.data) {
    return mapLoadError(stateFile, "invalid_envelope", "Persisted envelope did not contain data.");
  }

  return {
    ok: true,
    stateFile,
    diskFingerprint: rawResult.fingerprint,
    data: parsed.data
  };
}

export function createFeatureSprintHeadlessSession(
  options: CreateFeatureSprintHeadlessSessionOptions
): FeatureSprintHeadlessSession {
  const adapter = options.adapter ?? createFileStorageAdapter(options.stateFilePath);
  const resolveNow = options.now ?? (() => new Date());

  let data: LifeHarnessData | null = null;
  let diskFingerprint: DiskFingerprint | null = null;
  let hasLoadedOnce = false;

  const coordinator =
    options.coordinator ??
    createLifeHarnessPersistenceCoordinator({
      getLatestState: () => {
        if (!data) {
          throw new Error("Headless session is not loaded.");
        }
        return data;
      },
      setLatestState: (state) => {
        data = state;
      },
      adapter,
      save: (nextState, _saveAdapter) => {
        const json = serializeEnvelope(nextState);
        const result = adapter.saveRawResult(json, { expectedFingerprint: diskFingerprint });
        return result.ok;
      }
    });

  const reloadFromDisk = async (isInitial: boolean): Promise<HeadlessSessionLoadResult> => {
    const now = resolveNow();
    const loaded = loadFromAdapter(adapter, now);
    if (loaded.ok && loaded.data) {
      data = loaded.data;
      diskFingerprint = loaded.diskFingerprint;
      hasLoadedOnce = true;
      coordinator.setLatestState(loaded.data);
    } else if (isInitial) {
      data = null;
      diskFingerprint = null;
    }
    // On non-initial reload failure, preserve last known-good state
    return loaded;
  };

  return {
    stateFilePath: adapter.stateFilePath,

    async load(): Promise<HeadlessSessionLoadResult> {
      return reloadFromDisk(true);
    },

    read(): LifeHarnessData | null {
      return data ? structuredClone(data) : null;
    },

    inspectPlan(planId: string, now = resolveNow()): HeadlessPlanInspectionResult {
      if (!data) {
        return { ok: false, code: "session_not_loaded", message: "Load the session before inspecting a plan." };
      }

      const plan = findPlan(data, planId);
      if (!plan) {
        return {
          ok: false,
          code: "plan_not_found",
          planId,
          message: `No Feature Sprint plan with id "${planId}".`
        };
      }

      const kernelMode = resolveFeatureSprintPlanKernelMode(plan);
      const next = getNextFeatureSprintLegalAction(data, planId, now);
      const nextLegalAction: HeadlessNextLegalActionResult =
        "action" in next ? { ok: true, next } : { ok: false, error: next.error };

      return {
        ok: true,
        planId,
        kernelManaged: isKernelManagedFeatureSprintPlan(plan),
        kernelMode,
        stateRevision: resolvePlanStateRevision(plan),
        nextLegalAction,
        openAttempt: summarizeOpenAttempt(getOpenFeatureSprintExecutionAttemptForPlan(data, planId))
      };
    },

    async mutate(
      mutation: (current: LifeHarnessData) => HeadlessMutationResult
    ): Promise<HeadlessSessionMutationResult> {
      if (!data || !diskFingerprint) {
        return {
          ok: false,
          persisted: false,
          code: "session_not_loaded",
          message: "Load the session before mutating state.",
          sessionReloaded: false
        };
      }

      const preDiskFingerprint = diskFingerprint;
      const workingCopy = structuredClone(data);

      let mutationResult: HeadlessMutationResult;
      try {
        mutationResult = mutation(workingCopy);
      } catch (error) {
        return {
          ok: false,
          persisted: false,
          code: "mutation_threw",
          message: error instanceof Error ? error.message : "Mutation callback threw an exception.",
          sessionReloaded: false
        };
      }

      if (!mutationResult.ok) {
        return {
          ok: false,
          persisted: false,
          code: "mutation_rejected",
          message: mutationResult.reason,
          sessionReloaded: false
        };
      }

      if (!mutationResult.state) {
        return {
          ok: false,
          persisted: false,
          code: "invalid_mutation_state",
          message: "Mutation returned ok without a LifeHarnessData snapshot.",
          sessionReloaded: false
        };
      }

      const json = serializeEnvelope(mutationResult.state);
      const saveResult = adapter.saveRawResult(json, { expectedFingerprint: preDiskFingerprint });
      if (!saveResult.ok) {
        if (saveResult.code === "stale_before_replace") {
          return {
            ok: false,
            persisted: false,
            code: "stale_disk_snapshot",
            message: saveResult.message,
            sessionReloaded: false
          };
        }
        return {
          ok: false,
          persisted: false,
          code: "persist_failed",
          message: saveResult.message,
          sessionReloaded: false
        };
      }

      data = mutationResult.state;
      diskFingerprint = saveResult.fingerprint;
      coordinator.cancelPendingAutosave();
      coordinator.setLatestState(mutationResult.state);
      return {
        ok: true,
        persisted: true,
        state: mutationResult.state,
        preDiskFingerprint,
        postDiskFingerprint: saveResult.fingerprint,
        metadata: mutationResult.metadata
      };
    },

    async flush(): Promise<HeadlessSessionFlushResult> {
      if (!data || !diskFingerprint) {
        return {
          ok: false,
          persisted: false,
          code: "session_not_loaded",
          message: "Load the session before flushing state.",
          sessionReloaded: false
        };
      }

      const json = serializeEnvelope(data);
      const saveResult = adapter.saveRawResult(json, { expectedFingerprint: diskFingerprint });
      if (!saveResult.ok) {
        if (saveResult.code === "stale_before_replace") {
          return {
            ok: false,
            persisted: false,
            code: "stale_disk_snapshot",
            message: saveResult.message,
            sessionReloaded: false
          };
        }
        return {
          ok: false,
          persisted: false,
          code: "persist_failed",
          message: saveResult.message,
          sessionReloaded: false
        };
      }

      diskFingerprint = saveResult.fingerprint;
      return { ok: true, persisted: true, postDiskFingerprint: saveResult.fingerprint };
    },

    async reload(): Promise<HeadlessSessionLoadResult> {
      return reloadFromDisk(!hasLoadedOnce);
    }
  };
}
