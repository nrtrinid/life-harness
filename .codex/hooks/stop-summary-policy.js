#!/usr/bin/env node
const { parseJsonInput, writeJson } = require("./hook-utils");
const { deltaFromBaseline } = require("./task-baseline");

const CHECKLIST_REASON =
  "Before stopping, append any missing completion-report sections:\n\n- Files changed\n- Tests/checks run\n- Known failures\n- Skipped checks and why\n- Boundary/scope risks\n\nPreserve the detailed technical handoff already provided. Do not replace it with a shorter summary. If a section has nothing to report, state ‘None.’";

function hasChecklist(message) {
  const text = String(message || "");
  const sections = [
    /^\s*(?:#{1,6}\s*)?files?\s+changed\s*[:\-]/im,
    /^\s*(?:#{1,6}\s*)?(?:tests?(?:\s*\/\s*checks?)?|tests?\s+and\s+checks?)\s+(?:run|checks?)?\s*[:\-]/im,
    /^\s*(?:#{1,6}\s*)?known\s+failures\s*[:\-]/im,
    /^\s*(?:#{1,6}\s*)?skipped\s+checks?(?:\s+and\s+why)?\s*[:\-]/im,
    /^\s*(?:#{1,6}\s*)?(?:boundary|scope)(?:\s*\/\s*(?:boundary|scope))?\s+risks?\s*[:\-]/im
  ];
  return sections.every((pattern) => pattern.test(text));
}

function evaluate(input) {
  if (!input || input.stop_hook_active === true) return {};
  const delta = deltaFromBaseline(input, input.cwd || process.cwd());
  if (!delta.ok) {
    return {
      systemMessage: `Stop summary hook baseline unavailable (${delta.reason}); allowing stop without change-report enforcement.`
    };
  }
  if (delta.changedPaths.length === 0) return {};
  if (hasChecklist(input.last_assistant_message)) return {};
  return {
    decision: "block",
    reason: CHECKLIST_REASON
  };
}

function main() {
  const input = parseJsonInput();
  if (!input) return writeJson({});
  writeJson(evaluate(input));
}

if (require.main === module) {
  main();
}

module.exports = { evaluate, hasChecklist };
