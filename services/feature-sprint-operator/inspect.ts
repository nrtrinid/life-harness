import { resolve } from "node:path";

import { createFeatureSprintHeadlessSession } from "../../src/state/lifeHarness/featureSprintHeadlessSession";

export type InspectCliArgsResult =
  | { ok: true; planId: string; stateFile: string }
  | { ok: false; error: string };

const KNOWN_FLAGS = new Set(["--plan-id", "--state-file"]);

export function parseArgs(argv: string[]): InspectCliArgsResult {
  let planId: string | undefined;
  let stateFile: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token.startsWith("--")) {
      if (!KNOWN_FLAGS.has(token)) {
        return { ok: false, error: `Unknown flag: ${token}` };
      }

      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, error: `Flag ${token} requires a value.` };
      }
      if (!value.trim()) {
        return { ok: false, error: `Flag ${token} value must not be empty.` };
      }

      if (token === "--plan-id") {
        if (planId !== undefined) {
          return { ok: false, error: "Duplicate --plan-id flag." };
        }
        planId = value.trim();
      } else if (token === "--state-file") {
        if (stateFile !== undefined) {
          return { ok: false, error: "Duplicate --state-file flag." };
        }
        stateFile = value.trim();
      }

      index += 1;
      continue;
    }

    return { ok: false, error: `Unexpected positional argument: ${token}` };
  }

  if (!stateFile) {
    return { ok: false, error: "Missing required --state-file <path>." };
  }
  if (!planId) {
    return { ok: false, error: "Missing required --plan-id <plan-id>." };
  }

  return { ok: true, planId, stateFile: resolve(stateFile) };
}

function printError(message: string): void {
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: message }, null, 2)}\n`
  );
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    printError(parsed.error);
    return 1;
  }

  const session = createFeatureSprintHeadlessSession({ stateFilePath: parsed.stateFile });
  const loaded = await session.load();
  if (!loaded.ok) {
    printError(loaded.error.message);
    return 1;
  }

  const inspection = session.inspectPlan(parsed.planId);
  if (!inspection.ok) {
    printError(inspection.message);
    return 1;
  }

  const nextLegalAction =
    inspection.nextLegalAction.ok === true
      ? {
          action: inspection.nextLegalAction.next.action,
          actionId: inspection.nextLegalAction.next.actionId,
          stateRevision: inspection.nextLegalAction.next.stateRevision,
          requiresHuman: inspection.nextLegalAction.next.requiresHuman,
          reason: inspection.nextLegalAction.next.reason
        }
      : {
          error: inspection.nextLegalAction.error
        };

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        planId: inspection.planId,
        kernelManaged: inspection.kernelManaged,
        kernelMode: inspection.kernelMode,
        stateRevision: inspection.stateRevision,
        nextLegalAction,
        openAttempt: inspection.openAttempt,
        stateFile: loaded.stateFile
      },
      null,
      2
    )}\n`
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      printError(error instanceof Error ? error.message : "Unexpected inspect failure.");
      process.exitCode = 1;
    });
}
