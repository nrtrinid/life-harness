# B70 direct agent launcher

Open a bounded local Qwen coding session — Read, Edit, and (optionally) one exact
approved test command — without any cloud model or orchestrator in the loop.

This must run on `DESKTOP-3DQ17ED` (SSH alias `b70`), not the laptop.

## Prerequisites

- The proven B70 runtime is installed and untouched (`llama.cpp` b10235 SYCL build,
  Qwen3-Coder-30B-A3B GGUF) — see `services/ai-gateway/README.md`.
- A target worktree: a real linked `git worktree` under
  `C:\Users\nicki\Projects\life-harness-worktrees\`, clean (`git status --short` empty),
  never the canonical checkout.

## Usage

```powershell
cd C:\Users\nicki\Projects\life-harness\scripts\b70-agent
.\b70-agent.ps1 `
    -Worktree 'C:\Users\nicki\Projects\life-harness-worktrees\my-task' `
    -ApprovedTestCommand 'python -m pytest services\ai-gateway\tests\test_specific_file.py -q'
```

Omit `-ApprovedTestCommand` for a Read/Edit-only session. This opens Claude Code's
normal interactive REPL, working directory fixed to the worktree, talking only to the
local B70 route (`ACGW → ai-gateway → llama-server → Qwen3-Coder`). Exit Claude Code
normally (`/exit` or Ctrl+D) to end the session; cleanup runs automatically.

For a scripted one-shot run (used for qualification, not required for everyday use),
add `-Prompt '<task text>'` to run non-interactively instead of opening the REPL.

### Finding the transcript and diff

Each run creates one directory under
`C:\Users\nicki\Projects\life-harness-sessions\<timestamp>\` — outside every git
repository — containing `session-config.json`, `session.stream.jsonl` (transcript),
`session.diff`, `session-result.json`, service logs, and `cleanup.json`. The path is
also printed at the end of the run.

### Exiting safely

Just exit Claude Code. The launcher's `finally` block always stops the services and
Scheduled Tasks it started for this session and writes `cleanup.json`, even if Claude
Code exits non-zero or is interrupted.

## What this does and does not do

- Starts `ai-gateway` and `anthropic-compat-gateway` fresh, scoped to this exact
  worktree and (if supplied) this exact approved test command; reuses `llama-server`
  if it is already healthy (it is model-only and config-independent), otherwise starts
  it via the proven launch configuration.
- Never commits or pushes. Never widens the tool set beyond `Read`, `Edit`, and the one
  configured `Bash(<exact command>)`.
- Does not manage services beyond what it itself started for this session; a
  pre-existing, unrelated `llama-server` is left exactly as found.
- Is not a general service manager, a Sprint Builder integration, or a persistent
  daemon — see `docs/` for the recovery-packet and review history behind this slice.

## Exit classifications

Printed as `CLASSIFICATION=<value>`: `host_rejected`, `worktree_rejected_<reason>`,
`worktree_not_clean`, `port_conflict_ai_gateway`, `port_conflict_acgw`,
`service_start_failed_<service>`, `service_health_failed_<service>`,
`session_completed`, `session_claude_code_nonzero_exit`.

## Tests

```powershell
Invoke-Pester -Script .\B70Agent.Tests.ps1
```

Covers host/worktree/allowlist validation and Scheduled Task process ownership with
mocks; requires no GPU or live services. The end-to-end service/Claude Code path is
exercised by the dogfood evidence referenced from the parent ticket, not by these
unit tests.
