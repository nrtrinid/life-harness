import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { validateFeatureWorktreeBinding } from "../src/worktree";

function runGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, shell: false, env: process.env });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} failed with ${code}`))
    );
  });
}

async function createRepo(root: string, name: string): Promise<string> {
  const repository = path.join(root, name);
  await mkdir(repository, { recursive: true });
  await runGit(repository, ["init"]);
  await runGit(repository, ["config", "user.email", "runner-test@example.com"]);
  await runGit(repository, ["config", "user.name", "Runner Test"]);
  await writeFile(path.join(repository, "README.md"), `# ${name}\n`);
  await runGit(repository, ["add", "README.md"]);
  await runGit(repository, ["commit", "-m", "init"]);
  return repository;
}

describe("validateFeatureWorktreeBinding", () => {
  const envSnapshot = { ...process.env };
  let root: string;
  let worktreeRoot: string;
  let repositoryA: string;
  let repositoryB: string;
  let worktreeA: string;
  let worktreeB: string;
  const branchName = "life-harness/shared-branch";

  beforeEach(async () => {
    process.env = { ...envSnapshot };
    root = await mkdtemp(path.join(os.tmpdir(), "feature-runner-binding-"));
    worktreeRoot = path.join(root, "worktrees");
    process.env.FEATURE_SPRINT_WORKTREE_ROOT = worktreeRoot;
    await mkdir(worktreeRoot, { recursive: true });
    repositoryA = await createRepo(root, "repo-a");
    repositoryB = await createRepo(root, "repo-b");
    worktreeA = path.join(worktreeRoot, "repo-a-worktree");
    worktreeB = path.join(worktreeRoot, "repo-b-worktree");
    await runGit(repositoryA, ["worktree", "add", "-b", branchName, worktreeA]);
    await runGit(repositoryB, ["worktree", "add", "-b", branchName, worktreeB]);
  });

  afterEach(async () => {
    process.env = { ...envSnapshot };
    await rm(root, { recursive: true, force: true });
  });

  it("accepts one canonical repository/worktree identity despite trailing separators", async () => {
    await expect(
      validateFeatureWorktreeBinding({
        repoPath: `${repositoryA}${path.sep}`,
        worktreePath: `${worktreeA}${path.sep}`,
        branchName
      })
    ).resolves.toMatchObject({ ok: true });
  });

  it("rejects a foreign linked worktree even when its branch name and root match", async () => {
    await expect(
      validateFeatureWorktreeBinding({
        repoPath: repositoryA,
        worktreePath: worktreeB,
        branchName
      })
    ).resolves.toMatchObject({
      ok: false,
      error: "Reserved worktree does not belong to the repository in the durable workspace binding."
    });
  });

  it("fails closed for relative paths, nested paths, primary checkouts, and paths outside the root", async () => {
    await expect(
      validateFeatureWorktreeBinding({ repoPath: "repo-a", worktreePath: worktreeA, branchName })
    ).resolves.toMatchObject({ ok: false, error: "repoPath must be an absolute path." });
    await expect(
      validateFeatureWorktreeBinding({ repoPath: repositoryA, worktreePath: "worktrees/repo-a", branchName })
    ).resolves.toMatchObject({ ok: false, error: "worktreePath must be an absolute path." });
    await mkdir(path.join(repositoryA, "nested"));
    await expect(
      validateFeatureWorktreeBinding({
        repoPath: path.join(repositoryA, "nested"),
        worktreePath: worktreeA,
        branchName
      })
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("repository top-level") });
    await expect(
      validateFeatureWorktreeBinding({ repoPath: repositoryA, worktreePath: repositoryA, branchName })
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("main repository checkout") });
    await expect(
      validateFeatureWorktreeBinding({ repoPath: repositoryA, worktreePath: repositoryB, branchName })
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("worktree root") });
  });

  it("rejects a symlink that resolves outside the configured worktree root when the platform permits it", async () => {
    const outside = path.join(root, "outside-worktree");
    await runGit(repositoryA, ["worktree", "add", "-b", "life-harness/outside", outside]);
    const link = path.join(worktreeRoot, "outside-link");
    try {
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    await expect(
      validateFeatureWorktreeBinding({
        repoPath: repositoryA,
        worktreePath: link,
        branchName: "life-harness/outside"
      })
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("worktree root") });
  });
});
