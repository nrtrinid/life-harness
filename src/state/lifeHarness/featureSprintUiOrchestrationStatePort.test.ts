import { describe, expect, it } from "vitest";

import { createSeedState } from "../../data/createSeedState";
import { createFeatureSprintUiOrchestrationStatePort } from "./featureSprintUiOrchestrationStatePort";
import type { LifeHarnessData } from "../../core/lifeHarnessData";

describe("createFeatureSprintUiOrchestrationStatePort", () => {
  it("persists before committing stateRef / dispatch", async () => {
    let memory = createSeedState("2026-07-29T12:00:00.000Z");
    let committed: LifeHarnessData | null = null;
    let persistCalls = 0;
    let persistOrder: string[] = [];

    const port = createFeatureSprintUiOrchestrationStatePort({
      getState: () => memory,
      persistSync: (next) => {
        persistCalls += 1;
        persistOrder.push("persist");
        memory = next;
        return true;
      },
      commitState: (next) => {
        persistOrder.push("commit");
        committed = next;
      }
    });

    const result = await port.mutate((current) => {
      const next = structuredClone(current);
      next.cards[0]!.title = "persisted-first";
      return { ok: true, state: next, value: "ok" };
    });

    expect(result.ok).toBe(true);
    expect(persistCalls).toBe(1);
    expect(persistOrder).toEqual(["persist", "commit"]);
    expect(committed).not.toBeNull();
    expect(committed!.cards[0]?.title).toBe("persisted-first");
  });

  it("leaves stateRef / dispatch unchanged when persistence fails", async () => {
    const original = createSeedState("2026-07-29T12:00:00.000Z");
    let memory = original;
    let committed: LifeHarnessData | null = null;

    const port = createFeatureSprintUiOrchestrationStatePort({
      getState: () => memory,
      persistSync: () => false,
      commitState: (next) => {
        committed = next;
        memory = next;
      }
    });

    const result = await port.mutate((current) => {
      const next = structuredClone(current);
      next.cards[0]!.title = "should-not-commit";
      return { ok: true, state: next, value: null };
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("persist_failed");
    expect(committed).toBeNull();
    expect(memory.cards[0]?.title).toBe(original.cards[0]?.title);
  });

  it("returns typed persistence failure when the synchronous writer throws", async () => {
    const original = createSeedState("2026-07-29T12:00:00.000Z");
    let committed = false;
    const port = createFeatureSprintUiOrchestrationStatePort({
      getState: () => original,
      persistSync: () => {
        throw new Error("storage unavailable");
      },
      commitState: () => {
        committed = true;
      }
    });

    const result = await port.mutate((current) => ({
      ok: true,
      state: current,
      value: null
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("persist_failed");
    expect(result.message).toContain("storage unavailable");
    expect(committed).toBe(false);
  });
});
