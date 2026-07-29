import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, resolve } from "node:path";

import type { StorageAdapter } from "./types";

/** On-disk identity used for stale-write detection (mtime + byte size). */
export type DiskFingerprint = {
  mtimeMs: number;
  size: number;
};

export type FileStorageLoadErrorCode = "missing_file" | "read_failed" | "permission_denied";

export type FileStorageSaveErrorCode =
  | "mkdir_failed"
  | "write_failed"
  | "rename_failed"
  | "stale_before_replace";

export type FileStorageLoadResult =
  | { ok: true; raw: string; fingerprint: DiskFingerprint }
  | { ok: false; code: FileStorageLoadErrorCode; message: string };

export type FileStorageSaveResult =
  | { ok: true; fingerprint: DiskFingerprint }
  | { ok: false; code: FileStorageSaveErrorCode; message: string };

export type FileStorageSaveOptions = {
  /**
   * When provided, the adapter re-reads the canonical file fingerprint immediately
   * before rename and refuses if it differs. This closes the check/rename race
   * for single-writer correctness. It does NOT constitute a full multi-process lock.
   *
   * Pass `null` to assert the file must not exist (initial-create guard).
   */
  expectedFingerprint?: DiskFingerprint | null;
};

export type FileStorageAdapter = StorageAdapter & {
  readonly stateFilePath: string;
  getDiskFingerprint(): DiskFingerprint | null;
  loadRawResult(): FileStorageLoadResult;
  saveRawResult(json: string, options?: FileStorageSaveOptions): FileStorageSaveResult;
};

function isPermissionError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function readFingerprint(stateFilePath: string): DiskFingerprint | null {
  if (!existsSync(stateFilePath)) {
    return null;
  }
  const stat = statSync(stateFilePath);
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

export function diskFingerprintsEqual(
  left: DiskFingerprint | null | undefined,
  right: DiskFingerprint | null | undefined
): boolean {
  if (!left || !right) {
    return false;
  }
  return left.mtimeMs === right.mtimeMs && left.size === right.size;
}

/**
 * Node-only file-backed Life Harness snapshot adapter.
 * Writes atomically via sibling temp file + conditional compare-before-replace.
 * Parent directories are created only on save, never on load.
 *
 * Single-writer only until the operator lease checkpoint.
 */
export function createFileStorageAdapter(
  stateFilePath: string,
  options?: {
    renameSync?: (tempPath: string, targetPath: string) => void;
  }
): FileStorageAdapter {
  const resolvedPath = resolve(stateFilePath);
  const renameFile = options?.renameSync ?? renameSync;

  const adapter: FileStorageAdapter = {
    stateFilePath: resolvedPath,

    isAvailable(): boolean {
      return true;
    },

    getDiskFingerprint(): DiskFingerprint | null {
      try {
        return readFingerprint(resolvedPath);
      } catch (error) {
        if (isPermissionError(error)) {
          return null;
        }
        throw error;
      }
    },

    loadRawResult(): FileStorageLoadResult {
      if (!existsSync(resolvedPath)) {
        return { ok: false, code: "missing_file", message: `State file not found: ${resolvedPath}` };
      }

      try {
        const raw = readFileSync(resolvedPath, "utf8");
        const fingerprint = readFingerprint(resolvedPath);
        if (!fingerprint) {
          return {
            ok: false,
            code: "read_failed",
            message: `Unable to fingerprint state file: ${resolvedPath}`
          };
        }
        return { ok: true, raw, fingerprint };
      } catch (error) {
        if (isPermissionError(error)) {
          return {
            ok: false,
            code: "permission_denied",
            message: error instanceof Error ? error.message : "Permission denied reading state file."
          };
        }
        return {
          ok: false,
          code: "read_failed",
          message: error instanceof Error ? error.message : "Failed to read state file."
        };
      }
    },

    loadRaw(): string | null {
      const result = adapter.loadRawResult();
      return result.ok ? result.raw : null;
    },

    saveRawResult(json: string, saveOpts?: FileStorageSaveOptions): FileStorageSaveResult {
      const parentDir = dirname(resolvedPath);
      try {
        if (!existsSync(parentDir)) {
          mkdirSync(parentDir, { recursive: true });
        }
      } catch (error) {
        return {
          ok: false,
          code: "mkdir_failed",
          message: error instanceof Error ? error.message : "Failed to create parent directory."
        };
      }

      const tempPath = `${resolvedPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        writeFileSync(tempPath, json, { encoding: "utf8", flag: "w" });
      } catch (error) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
        if (isPermissionError(error)) {
          return {
            ok: false,
            code: "write_failed",
            message: error instanceof Error ? error.message : "Permission denied writing temp file."
          };
        }
        return {
          ok: false,
          code: "write_failed",
          message: error instanceof Error ? error.message : "Failed to write temp state file."
        };
      }

      if (saveOpts && "expectedFingerprint" in saveOpts) {
        const currentFingerprint = readFingerprint(resolvedPath);
        const expected = saveOpts.expectedFingerprint;

        if (expected === null) {
          if (currentFingerprint !== null) {
            try {
              rmSync(tempPath, { force: true });
            } catch {
              // ignore cleanup failure
            }
            return {
              ok: false,
              code: "stale_before_replace",
              message:
                "Expected canonical file to not exist, but it was created by another writer."
            };
          }
        } else {
          if (!diskFingerprintsEqual(expected, currentFingerprint)) {
            try {
              rmSync(tempPath, { force: true });
            } catch {
              // ignore cleanup failure
            }
            return {
              ok: false,
              code: "stale_before_replace",
              message:
                "Canonical file fingerprint changed between session load and save. Another writer modified the file."
            };
          }
        }
      }

      try {
        renameFile(tempPath, resolvedPath);
      } catch (error) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
        return {
          ok: false,
          code: "rename_failed",
          message: error instanceof Error ? error.message : "Failed to atomically replace state file."
        };
      }

      const fingerprint = readFingerprint(resolvedPath);
      if (!fingerprint) {
        return {
          ok: false,
          code: "rename_failed",
          message: "State file missing after atomic rename."
        };
      }
      return { ok: true, fingerprint };
    },

    saveRaw(json: string): void {
      const result = adapter.saveRawResult(json);
      if (!result.ok) {
        throw new Error(result.message);
      }
    },

    clear(): void {
      if (existsSync(resolvedPath)) {
        rmSync(resolvedPath, { force: true });
      }
    }
  };

  return adapter;
}
