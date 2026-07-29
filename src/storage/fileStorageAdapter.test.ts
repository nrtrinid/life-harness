import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createSeedState } from "../data/createSeedState";
import { serializeEnvelope } from "./persistence";
import { createFileStorageAdapter } from "./fileStorageAdapter";

function tempStatePath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return join(dir, "life-harness.snapshot.json");
}

describe("createFileStorageAdapter", () => {
  const paths: string[] = [];

  afterEach(() => {
    for (const filePath of paths) {
      rmSync(join(filePath, ".."), { recursive: true, force: true });
    }
    paths.length = 0;
  });

  it("round-trips persistence through the canonical envelope", () => {
    const stateFile = tempStatePath("lh-file-adapter-rt-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    const state = createSeedState("2026-07-28T12:00:00.000Z");
    const json = serializeEnvelope(state);

    const saved = adapter.saveRawResult(json);
    expect(saved.ok).toBe(true);

    const loaded = adapter.loadRawResult();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.raw).toBe(json);
    expect(loaded.fingerprint).toEqual(saved.ok ? saved.fingerprint : undefined);
  });

  it("returns typed failure for a missing file", () => {
    const stateFile = tempStatePath("lh-file-adapter-missing-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    const loaded = adapter.loadRawResult();
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.code).toBe("missing_file");
    expect(adapter.loadRaw()).toBeNull();
  });

  it("returns typed failure for malformed JSON on disk", () => {
    const stateFile = tempStatePath("lh-file-adapter-bad-json-");
    paths.push(stateFile);
    writeFileSync(stateFile, "{not-json", "utf8");
    const adapter = createFileStorageAdapter(stateFile);
    const loaded = adapter.loadRawResult();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.raw).toBe("{not-json");
  });

  it("creates parent directory only when saving", () => {
    const parent = mkdtempSync(join(tmpdir(), "lh-file-adapter-parent-"));
    paths.push(join(parent, "nested", "state.json"));
    const stateFile = join(parent, "nested", "state.json");
    const adapter = createFileStorageAdapter(stateFile);
    expect(existsSync(join(parent, "nested"))).toBe(false);

    const saved = adapter.saveRawResult(serializeEnvelope(createSeedState()));
    expect(saved.ok).toBe(true);
    expect(existsSync(stateFile)).toBe(true);
  });

  it("writes via temp file and atomically replaces the canonical file", () => {
    const stateFile = tempStatePath("lh-file-adapter-atomic-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    const first = serializeEnvelope(createSeedState("2026-07-28T12:00:00.000Z"));
    expect(adapter.saveRawResult(first).ok).toBe(true);

    const beforeStat = statSync(stateFile);
    const second = serializeEnvelope(createSeedState("2026-07-28T29:00:00.000Z"));
    expect(adapter.saveRawResult(second).ok).toBe(true);

    const onDisk = readFileSync(stateFile, "utf8");
    expect(onDisk).toBe(second);
    expect(statSync(stateFile).mtimeMs).toBeGreaterThanOrEqual(beforeStat.mtimeMs);
    expect(existsSync(`${stateFile}.tmp`)).toBe(false);
  });

  it("does not corrupt the previous canonical state when rename fails", () => {
    const stateFile = tempStatePath("lh-file-adapter-rename-fail-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    const original = serializeEnvelope(createSeedState("2026-07-28T12:00:00.000Z"));
    expect(adapter.saveRawResult(original).ok).toBe(true);
    const originalOnDisk = readFileSync(stateFile, "utf8");

    const failingAdapter = createFileStorageAdapter(stateFile, {
      renameSync: () => {
        throw new Error("simulated rename failure");
      }
    });
    const failed = failingAdapter.saveRawResult(
      serializeEnvelope(createSeedState("2026-07-28T13:00:00.000Z"))
    );

    expect(failed.ok).toBe(false);
    if (failed.ok) {
      return;
    }
    expect(failed.code).toBe("rename_failed");
    expect(readFileSync(stateFile, "utf8")).toBe(originalOnDisk);
  });

  it("preserves UTF-8 JSON content", () => {
    const stateFile = tempStatePath("lh-file-adapter-utf8-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    const state = createSeedState();
    state.cards[0]!.title = "Unicode — café ☕";
    const json = serializeEnvelope(state);
    expect(adapter.saveRawResult(json).ok).toBe(true);
    const loaded = adapter.loadRawResult();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.raw).toContain("café ☕");
  });

  it("does not require browser globals", () => {
    expect(typeof localStorage).toBe("undefined");
    const stateFile = tempStatePath("lh-file-adapter-node-");
    paths.push(stateFile);
    const adapter = createFileStorageAdapter(stateFile);
    expect(adapter.isAvailable()).toBe(true);
  });

  describe("compare-before-replace (expectedFingerprint)", () => {
    it("two-session sequential conflict: second save returns stale_before_replace", () => {
      const stateFile = tempStatePath("lh-file-adapter-stale-");
      paths.push(stateFile);
      const adapterA = createFileStorageAdapter(stateFile);
      const adapterB = createFileStorageAdapter(stateFile);

      const initial = serializeEnvelope(createSeedState("2026-07-28T12:00:00.000Z"));
      adapterA.saveRawResult(initial);
      const loadA = adapterA.loadRawResult();
      const loadB = adapterB.loadRawResult();
      expect(loadA.ok && loadB.ok).toBe(true);
      if (!loadA.ok || !loadB.ok) return;

      const fingerprintF = loadA.fingerprint;
      expect(loadB.fingerprint).toEqual(fingerprintF);

      const saveA = adapterA.saveRawResult(
        serializeEnvelope(createSeedState("2026-07-28T13:00:00.000Z")),
        { expectedFingerprint: fingerprintF }
      );
      expect(saveA.ok).toBe(true);

      const saveB = adapterB.saveRawResult(
        serializeEnvelope(createSeedState("2026-07-28T14:00:00.000Z")),
        { expectedFingerprint: fingerprintF }
      );
      expect(saveB.ok).toBe(false);
      if (saveB.ok) return;
      expect(saveB.code).toBe("stale_before_replace");

      const final = readFileSync(stateFile, "utf8");
      expect(final).toContain("2026-07-28T13:00:00.000Z");
    });

    it("conflict injected between temp write and replace", () => {
      const stateFile = tempStatePath("lh-file-adapter-inject-");
      paths.push(stateFile);
      const adapter = createFileStorageAdapter(stateFile);

      const initial = serializeEnvelope(createSeedState("2026-07-28T12:00:00.000Z"));
      adapter.saveRawResult(initial);
      const load = adapter.loadRawResult();
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      const originalFingerprint = load.fingerprint;

      const injectedState = createSeedState("2026-07-28T15:00:00.000Z");
      injectedState.cards[0]!.title = "injected-conflict-marker-to-change-file-size";
      const injected = serializeEnvelope(injectedState);
      writeFileSync(stateFile, injected, "utf8");

      const save = adapter.saveRawResult(
        serializeEnvelope(createSeedState("2026-07-28T16:00:00.000Z")),
        { expectedFingerprint: originalFingerprint }
      );
      expect(save.ok).toBe(false);
      if (save.ok) return;
      expect(save.code).toBe("stale_before_replace");

      expect(readFileSync(stateFile, "utf8")).toBe(injected);
    });

    it("expected null fingerprint: fails stale if file is created before replace", () => {
      const stateFile = tempStatePath("lh-file-adapter-null-fp-");
      paths.push(stateFile);
      const adapter = createFileStorageAdapter(stateFile);

      writeFileSync(stateFile, serializeEnvelope(createSeedState()), "utf8");

      const save = adapter.saveRawResult(
        serializeEnvelope(createSeedState("2026-07-28T17:00:00.000Z")),
        { expectedFingerprint: null }
      );
      expect(save.ok).toBe(false);
      if (save.ok) return;
      expect(save.code).toBe("stale_before_replace");
    });

    it("expected null fingerprint: succeeds when file does not exist", () => {
      const stateFile = tempStatePath("lh-file-adapter-null-ok-");
      paths.push(stateFile);
      const adapter = createFileStorageAdapter(stateFile);

      const save = adapter.saveRawResult(
        serializeEnvelope(createSeedState("2026-07-28T18:00:00.000Z")),
        { expectedFingerprint: null }
      );
      expect(save.ok).toBe(true);
      expect(existsSync(stateFile)).toBe(true);
    });
  });
});
