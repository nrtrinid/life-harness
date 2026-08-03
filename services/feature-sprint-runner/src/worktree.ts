import { spawn } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const BRANCH_MAX_LENGTH = 80;

export type CreateFeatureWorktreeInput = {
  repoPath: string;
  baseRef?: string;
  branchHint?: string;
  cardId?: string;
  planId?: string;
};

export type CreateFeatureWorktreeResult =
  | { ok: true; worktreePath: string; branchName: string; repoTopLevel: string }
  | { ok: false; error: string };

function runGit(
  cwd: string,
  args: string[]
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      shell: false,
      cwd,
      env: process.env
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (exitCode) => {
      resolve({
        ok: exitCode === 0,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });

    child.on("error", (error) => {
      resolve({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : "Failed to spawn git."
      });
    });
  });
}

type CanonicalPathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

function pathsEqual(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US")
    : left === right;
}

function isUnderPath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    Boolean(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function canonicalExistingAbsolutePath(
  value: string,
  label: string
): Promise<CanonicalPathResult> {
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { ok: false, error: `${label} must be an absolute path.` };
  }
  try {
    return { ok: true, path: await realpath(trimmed) };
  } catch {
    return { ok: false, error: `${label} is missing or cannot be resolved.` };
  }
}

async function canonicalGitTopLevel(cwd: string, label: string): Promise<CanonicalPathResult> {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.stdout || `${label} is not a git repository.` };
  }
  return canonicalExistingAbsolutePath(result.stdout, `${label} git top-level`);
}

async function canonicalGitCommonDir(cwd: string, label: string): Promise<CanonicalPathResult> {
  const result = await runGit(cwd, ["rev-parse", "--git-common-dir"]);
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.stdout || `${label} has no git common directory.` };
  }
  return canonicalExistingAbsolutePath(
    path.isAbsolute(result.stdout) ? result.stdout : path.resolve(cwd, result.stdout),
    `${label} git common directory`
  );
}

async function isLinkedGitWorktree(worktreePath: string): Promise<boolean> {
  try {
    return (await stat(path.join(worktreePath, ".git"))).isFile();
  } catch {
    return false;
  }
}

export function sanitizeBranchName(raw: string): string {
  const sanitized = raw
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-./]+|[-./]+$/g, "");

  const suffix = Math.random().toString(36).slice(2, 8);
  const base = sanitized || "feature-step";
  const maxBaseLength = Math.max(1, BRANCH_MAX_LENGTH - suffix.length - 1);
  return `${base.slice(0, maxBaseLength)}-${suffix}`;
}

export function resolveWorktreeRoot(): string {
  const configured = process.env.FEATURE_SPRINT_WORKTREE_ROOT?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(os.tmpdir(), "life-harness-feature-worktrees");
}

export async function validateGitRepo(repoPath: string): Promise<
  | { ok: true; repoTopLevel: string }
  | { ok: false; error: string }
> {
  const repository = await canonicalExistingAbsolutePath(repoPath, "repoPath");
  if (!repository.ok) return repository;
  const topLevel = await canonicalGitTopLevel(repository.path, "repoPath");
  if (!topLevel.ok) return topLevel;
  if (!pathsEqual(repository.path, topLevel.path)) {
    return { ok: false, error: "repoPath must identify the repository top-level, not a nested directory." };
  }
  return { ok: true, repoTopLevel: topLevel.path };
}

function buildDefaultBranchName(input: CreateFeatureWorktreeInput): string {
  const anchor = input.cardId || input.planId || "feature-step";
  const timestamp = Date.now().toString(36);
  return sanitizeBranchName(`life-harness/feature-step-${anchor}-${timestamp}`);
}

export async function createFeatureWorktree(
  input: CreateFeatureWorktreeInput
): Promise<CreateFeatureWorktreeResult> {
  const validated = await validateGitRepo(input.repoPath);
  if (!validated.ok) {
    return validated;
  }

  const branchName = sanitizeBranchName(input.branchHint?.trim() || buildDefaultBranchName(input));
  const baseRef = input.baseRef?.trim() || "HEAD";
  const worktreeRoot = resolveWorktreeRoot();
  await mkdir(worktreeRoot, { recursive: true });

  const worktreePath = path.join(worktreeRoot, branchName);
  const addResult = await runGit(validated.repoTopLevel, [
    "worktree",
    "add",
    "-b",
    branchName,
    worktreePath,
    baseRef
  ]);

  if (!addResult.ok) {
    return {
      ok: false,
      error: addResult.stderr || addResult.stdout || "Failed to create git worktree."
    };
  }

  return {
    ok: true,
    worktreePath,
    branchName,
    repoTopLevel: validated.repoTopLevel
  };
}

/** Validate a controller-reserved worktree before a runner is allowed to use it. */
export async function validateFeatureWorktreeBinding(input: {
  repoPath: string;
  worktreePath: string;
  branchName: string;
}): Promise<{ ok: true; repoTopLevel: string } | { ok: false; error: string }> {
  const repository = await validateGitRepo(input.repoPath);
  if (!repository.ok) {
    return repository;
  }
  const worktree = await canonicalExistingAbsolutePath(input.worktreePath, "worktreePath");
  if (!worktree.ok) return worktree;
  if (pathsEqual(worktree.path, repository.repoTopLevel)) {
    return { ok: false, error: "Implementation must not run against the main repository checkout." };
  }
  const worktreeRoot = await canonicalExistingAbsolutePath(
    resolveWorktreeRoot(),
    "Feature Sprint worktree root"
  );
  if (!worktreeRoot.ok) return worktreeRoot;
  if (!isUnderPath(worktreeRoot.path, worktree.path)) {
    return {
      ok: false,
      error: "Implementation workspace must remain beneath the configured Feature Sprint worktree root."
    };
  }
  if (!(await isLinkedGitWorktree(worktree.path))) {
    return { ok: false, error: "Implementation must run in a linked git worktree (not the main checkout)." };
  }
  const worktreeTopLevel = await canonicalGitTopLevel(worktree.path, "worktreePath");
  if (!worktreeTopLevel.ok) return worktreeTopLevel;
  if (!pathsEqual(worktree.path, worktreeTopLevel.path)) {
    return {
      ok: false,
      error: "worktreePath must identify the linked worktree top-level, not a nested directory."
    };
  }
  const repositoryCommonDir = await canonicalGitCommonDir(repository.repoTopLevel, "repoPath");
  if (!repositoryCommonDir.ok) return repositoryCommonDir;
  const worktreeCommonDir = await canonicalGitCommonDir(worktree.path, "worktreePath");
  if (!worktreeCommonDir.ok) return worktreeCommonDir;
  if (!pathsEqual(repositoryCommonDir.path, worktreeCommonDir.path)) {
    return {
      ok: false,
      error: "Reserved worktree does not belong to the repository in the durable workspace binding."
    };
  }
  const branch = await runGit(worktree.path, ["branch", "--show-current"]);
  if (!branch.ok || branch.stdout !== input.branchName) {
    return { ok: false, error: "Reserved worktree branch does not match the durable workspace binding." };
  }
  return { ok: true, repoTopLevel: repository.repoTopLevel };
}
