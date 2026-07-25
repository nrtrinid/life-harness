#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { captureBaseline } = require("./task-baseline");
const { evaluate } = require("./stop-summary-policy");

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "life-harness-stop-hook-test-"));
process.env.LIFE_HARNESS_HOOK_BASELINE_DIR = path.join(TEMP_ROOT, "baselines");

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
}

function repo(name) {
  const root = path.join(TEMP_ROOT, name);
  fs.mkdirSync(root, { recursive: true });
  git(root, ["init"]);
  git(root, ["config", "user.email", "hook-test@example.invalid"]);
  git(root, ["config", "user.name", "Hook Test"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
  git(root, ["add", "tracked.txt"]);
  git(root, ["commit", "-m", "base"]);
  return root;
}

function input(root, session = "session-a", message = "Done.") {
  return { cwd: root, session_id: session, last_assistant_message: message, stop_hook_active: false };
}

function capture(root, session = "session-a") {
  const result = captureBaseline(input(root, session), root);
  assert.equal(result.captured, true);
  return result;
}

const COMPLETE = `Files changed: x\nTests/checks run: x\nKnown failures: None\nSkipped checks and why: None\nBoundary/scope risks: None`;
const INCOMPLETE = `Files changed: x\nTests/checks run: x\nKnown failures: None\nSkipped checks and why: None`;

function expectAllow(root, session, message = "Done.") {
  assert.deepEqual(evaluate(input(root, session, message)), {});
}

function expectBlock(root, session, message = "Done.") {
  assert.equal(evaluate(input(root, session, message)).decision, "block");
}

const checks = [
  () => { const r = repo("clean"); capture(r); expectAllow(r, "session-a"); },
  () => { const r = repo("tracked"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "changed\n"); expectBlock(r, "session-a"); },
  () => { const r = repo("untracked"); capture(r); fs.writeFileSync(path.join(r, "new.txt"), "new\n"); expectBlock(r, "session-a"); },
  () => { const r = repo("dirty-unchanged"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); capture(r); expectAllow(r, "session-a"); },
  () => { const r = repo("dirty-further"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "further\n"); expectBlock(r, "session-a"); },
  () => { const r = repo("dirty-restored"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "temporary\n"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); expectAllow(r, "session-a"); },
  () => { const r = repo("multi-dirty"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); fs.writeFileSync(path.join(r, "other.txt"), "old\n"); capture(r); fs.writeFileSync(path.join(r, "new.txt"), "new\n"); expectBlock(r, "session-a"); },
  () => { const r = repo("complete"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "changed\n"); expectAllow(r, "session-a", COMPLETE); },
  () => { const r = repo("incomplete"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "changed\n"); expectBlock(r, "session-a", INCOMPLETE); },
  () => { const r = repo("corrective"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "changed\n"); expectAllow(r, "session-a", COMPLETE); },
  () => { const r = repo("loop"); capture(r); fs.writeFileSync(path.join(r, "tracked.txt"), "changed\n"); assert.deepEqual(evaluate({ ...input(r), stop_hook_active: true }), {}); },
  () => { const a = repo("worktree-a"); const b = repo("worktree-b"); capture(a, "same"); capture(b, "same"); fs.writeFileSync(path.join(b, "tracked.txt"), "changed\n"); expectAllow(a, "same"); expectBlock(b, "same"); },
  () => { const r = repo("sessions"); fs.writeFileSync(path.join(r, "tracked.txt"), "first\n"); capture(r, "one"); fs.writeFileSync(path.join(r, "tracked.txt"), "second\n"); capture(r, "two"); expectBlock(r, "one"); expectAllow(r, "two"); },
  () => { const r = repo("ignored"); fs.writeFileSync(path.join(r, ".gitignore"), ".venv/\ncache/\n"); git(r, ["add", ".gitignore"]); git(r, ["commit", "-m", "ignore"]); capture(r); fs.mkdirSync(path.join(r, ".venv")); fs.writeFileSync(path.join(r, ".venv", "x"), "ignored"); expectAllow(r, "session-a"); },
  () => { const r = repo("missing"); const output = evaluate(input(r)); assert.equal(output.decision, undefined); assert.match(output.systemMessage, /baseline unavailable/); },
  () => { const r = repo("corrupt"); const baseline = capture(r); fs.writeFileSync(baseline.path, "not json"); const output = evaluate(input(r)); assert.equal(output.decision, undefined); assert.match(output.systemMessage, /baseline unavailable/); },
  () => { const r = repo("readonly-dirty"); fs.writeFileSync(path.join(r, "tracked.txt"), "dirty\n"); capture(r); expectAllow(r, "session-a"); }
];

function run() {
  checks.forEach((check) => check());
  console.log(`stop summary policy: PASS (${checks.length} checks)`);
}

if (require.main === module) {
  try { run(); } finally { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); }
}

module.exports = { run };
