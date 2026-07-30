import type { LifeHarnessData } from "../../core/lifeHarnessData";
import type { StorageAdapter } from "../../storage/types";
import { savePersistedState } from "../../storage/persistence";
import type {
  FeatureSprintOrchestrationStatePort,
  FeatureSprintStateMutation,
  FeatureSprintStatePortFailure
} from "./featureSprintOrchestrationStatePort";

export type FeatureSprintUiOrchestrationStatePortOptions = {
  /** Authoritative in-memory snapshot (provider stateRef). */
  getState: () => LifeHarnessData;
  /**
   * Commit after a successful durable write only.
   * Must update stateRef, React dispatch, and the persistence coordinator latest pointer.
   */
  commitState: (state: LifeHarnessData) => void;
  /**
   * Synchronously persist without updating in-memory pointers.
   * Return false on write failure — callers must not commit.
   */
  persistSync: (state: LifeHarnessData) => boolean;
  /** Cancel any pending debounced autosave before a sync write. */
  cancelPendingAutosave?: () => void;
};

/**
 * Browser-safe orchestration state port.
 *
 * Persistence order (fixes prior create-history / flush weakness):
 *   clone → mutate → persistSync → only then commitState
 *
 * A persistence failure leaves stateRef, dispatch, and latest pointer unchanged.
 */
export function createFeatureSprintUiOrchestrationStatePort(
  options: FeatureSprintUiOrchestrationStatePortOptions
): FeatureSprintOrchestrationStatePort {
  return {
    async read() {
      try {
        return { ok: true, state: structuredClone(options.getState()) };
      } catch (error) {
        return {
          ok: false,
          code: "read_failed",
          message: error instanceof Error ? error.message : "Failed to read UI state."
        };
      }
    },

    async mutate<T>(operation: (current: LifeHarnessData) => FeatureSprintStateMutation<T>) {
      let proposed: FeatureSprintStateMutation<T>;
      try {
        proposed = operation(structuredClone(options.getState()));
      } catch (error) {
        return {
          ok: false,
          code: "mutation_threw",
          message: error instanceof Error ? error.message : "UI state mutation threw."
        } satisfies FeatureSprintStatePortFailure;
      }

      if (!proposed.ok) {
        return {
          ok: false,
          code: "mutation_rejected",
          message: proposed.message,
          detailCode: proposed.code
        } satisfies FeatureSprintStatePortFailure;
      }

      let persisted = false;
      try {
        options.cancelPendingAutosave?.();
        persisted = options.persistSync(proposed.state);
      } catch (error) {
        return {
          ok: false,
          code: "persist_failed",
          message:
            error instanceof Error
              ? error.message
              : "Could not synchronously persist Feature Sprint orchestration state."
        } satisfies FeatureSprintStatePortFailure;
      }
      if (!persisted) {
        return {
          ok: false,
          code: "persist_failed",
          message: "Could not synchronously persist Feature Sprint orchestration state."
        } satisfies FeatureSprintStatePortFailure;
      }

      options.commitState(proposed.state);
      return {
        ok: true,
        persisted: true,
        state: proposed.state,
        value: proposed.value
      };
    }
  };
}

/**
 * Helper for wiring UI port persistence through a StorageAdapter without
 * updating in-memory pointers before the write succeeds.
 */
export function persistLifeHarnessDataSync(
  state: LifeHarnessData,
  adapter: StorageAdapter,
  save: (data: LifeHarnessData, adapter?: StorageAdapter) => boolean = savePersistedState
): boolean {
  return save(state, adapter);
}
