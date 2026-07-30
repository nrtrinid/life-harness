import type { LifeHarnessData } from "../../core/lifeHarnessData";

/**
 * Platform-neutral persisted state port for Feature Sprint worker orchestration.
 * A successful mutate() means the proposed state was synchronously persisted and
 * the returned state is authoritative — no later flush is required.
 */

export type FeatureSprintStatePortFailureCode =
  | "session_not_loaded"
  | "stale_disk_snapshot"
  | "persist_failed"
  | "mutation_rejected"
  | "mutation_threw"
  | "read_failed";

export type FeatureSprintStatePortFailure = {
  ok: false;
  code: FeatureSprintStatePortFailureCode;
  message: string;
  /** Operation-level discriminant when code is mutation_rejected. */
  detailCode?: string;
};

export type FeatureSprintOrchestrationStatePortCode =
  | "stale_snapshot"
  | "persist_failed"
  | "mutation_threw"
  | "state_unavailable";

export type FeatureSprintStateMutation<T> =
  | {
      ok: true;
      state: LifeHarnessData;
      value: T;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export type FeatureSprintOrchestrationStatePort = {
  read(): Promise<{ ok: true; state: LifeHarnessData } | FeatureSprintStatePortFailure>;

  mutate<T>(
    operation: (current: LifeHarnessData) => FeatureSprintStateMutation<T>
  ): Promise<
    | {
        ok: true;
        persisted: true;
        state: LifeHarnessData;
        value: T;
      }
    | FeatureSprintStatePortFailure
  >;
};
