#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseJsonInput, writeJson } = require("./hook-utils");

const VERSION = 1;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function resolveRepo(cwd = process.cwd()) {
  try {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
    const gitDir = git(cwd, ["rev-parse", "--git-dir"]).trim();
    return { root: path.resolve(root), gitDir: path.resolve(root, gitDir) };
  } catch {
    return null;
  }
}

function hashFile(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "missing";
  }
}

function snapshot(repo) {
  const raw = git(repo.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const fields = raw.split("\0");
  const entries = {};
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index];
    if (!record) continue;
    const status = record.slice(0, 2);
    const paths = [record.slice(3)];
    if (status.includes("R") || status.includes("C")) paths.push(fields[++index] || "");
    for (const relativePath of paths.filter(Boolean)) {
      entries[relativePath] = { status, fingerprint: hashFile(path.join(repo.root, relativePath)) };
    }
  }
  return entries;
}

function baselineDirectory() {
  return process.env.LIFE_HARNESS_HOOK_BASELINE_DIR || path.join(os.tmpdir(), "life-harness-codex-hook-baselines");
}

function baselinePath(repo, input) {
  const sessionId = String(input?.session_id || input?.sessionId || "");
  if (!sessionId) return null;
  const key = crypto.createHash("sha256").update(`${repo.root}\0${repo.gitDir}\0${sessionId}`).digest("hex");
  return path.join(baselineDirectory(), `${key}.json`);
}

function captureBaseline(input, cwd = process.cwd()) {
  const repo = resolveRepo(cwd);
  if (!repo) return { captured: false, reason: "not a git repository" };
  const target = baselinePath(repo, input);
  if (!target) return { captured: false, reason: "missing session id" };
  const record = {
    version: VERSION,
    repositoryRoot: repo.root,
    gitDir: repo.gitDir,
    head: git(repo.root, ["rev-parse", "HEAD"]).trim(),
    branch: git(repo.root, ["branch", "--show-current"]).trim(),
    sessionId: String(input.session_id || input.sessionId),
    turnId: input.turn_id || input.turnId || null,
    timestamp: new Date().toISOString(),
    entries: snapshot(repo)
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
  return { captured: true, path: target, record };
}

function readBaseline(input, cwd = process.cwd()) {
  const repo = resolveRepo(cwd);
  if (!repo) return { ok: false, reason: "not a git repository" };
  const target = baselinePath(repo, input);
  if (!target) return { ok: false, reason: "missing session id" };
  try {
    const record = JSON.parse(fs.readFileSync(target, "utf8"));
    if (record.version !== VERSION || record.repositoryRoot !== repo.root || record.gitDir !== repo.gitDir || record.sessionId !== String(input.session_id || input.sessionId) || !record.entries || typeof record.entries !== "object") {
      return { ok: false, reason: "baseline identity mismatch" };
    }
    return { ok: true, repo, record, path: target };
  } catch {
    return { ok: false, reason: "baseline missing or corrupt" };
  }
}

function deltaFromBaseline(input, cwd = process.cwd()) {
  const baseline = readBaseline(input, cwd);
  if (!baseline.ok) return baseline;
  const current = snapshot(baseline.repo);
  const paths = new Set([...Object.keys(baseline.record.entries), ...Object.keys(current)]);
  const changedPaths = [...paths].filter((filePath) => JSON.stringify(baseline.record.entries[filePath] || null) !== JSON.stringify(current[filePath] || null)).sort();
  return { ok: true, changedPaths, current, baseline: baseline.record };
}

function main() {
  const input = parseJsonInput();
  if (!input) return writeJson({});
  captureBaseline(input, input.cwd || process.cwd());
  writeJson({});
}

if (require.main === module) main();

module.exports = { captureBaseline, deltaFromBaseline, resolveRepo, snapshot };
