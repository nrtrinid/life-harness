import type { FeatureSprintHeadlessSession } from "../../src/state/lifeHarness/featureSprintHeadlessSession";
import type {
  FeatureSprintOrchestrationStatePort,
  FeatureSprintStateMutation,
  FeatureSprintStatePortFailure
} from "../../src/state/lifeHarness/featureSprintOrchestrationStatePort";
import type { LifeHarnessData } from "../../src/core/lifeHarnessData";

/**
 * Adapts the file-backed FeatureSprintHeadlessSession to the shared
 * orchestration state-port contract. Keeps Node filesystem imports out of
 * browser bundles (lives under services/).
 */
export function createFeatureSprintHeadlessOrchestrationStatePort(
  session: FeatureSprintHeadlessSession
): FeatureSprintOrchestrationStatePort {
  return {
    async read() {
      const loaded = session.read();
      if (!loaded) {
        return {
          ok: false,
          code: "session_not_loaded",
          message: "Headless session is not loaded."
        } satisfies FeatureSprintStatePortFailure;
      }
      return { ok: true, state: loaded };
    },

    async mutate<T>(operation: (current: LifeHarnessData) => FeatureSprintStateMutation<T>) {
      let proposed: FeatureSprintStateMutation<T> | undefined;
      const result = await session.mutate((current) => {
        proposed = operation(current);
        if (!proposed.ok) {
          return {
            ok: false,
            reason: proposed.message,
            metadata: { detailCode: proposed.code }
          };
        }
        return {
          ok: true,
          state: proposed.state
        };
      });

      if (!result.ok) {
        const code: FeatureSprintStatePortFailure["code"] =
          result.code === "stale_disk_snapshot"
            ? "stale_disk_snapshot"
            : result.code === "session_not_loaded"
              ? "session_not_loaded"
              : result.code === "mutation_threw"
                ? "mutation_threw"
                : result.code === "mutation_rejected"
                  ? "mutation_rejected"
                : "persist_failed";
        return {
          ok: false,
          code,
          message: result.message,
          detailCode:
            result.code === "mutation_rejected" && proposed && !proposed.ok
              ? proposed.code
              : undefined
        } satisfies FeatureSprintStatePortFailure;
      }

      if (!proposed?.ok) {
        return {
          ok: false,
          code: "mutation_threw",
          message: "Headless session completed without an accepted orchestration mutation."
        } satisfies FeatureSprintStatePortFailure;
      }

      return {
        ok: true,
        persisted: true,
        state: result.state,
        value: proposed.value
      };
    }
  };
}
