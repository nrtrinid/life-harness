# B70 direct agent launcher

Open a bounded local Qwen coding session — Read, Edit, create-only Write, and
(optionally) one exact approved test command — without any cloud model or
orchestrator in the loop.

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

Omit `-ApprovedTestCommand` for a Read/Edit/Write-only session. This opens Claude Code's
normal interactive REPL, working directory fixed to the worktree, talking only to the
local B70 route (`ACGW → ai-gateway → llama-server → Qwen3-Coder`). Exit Claude Code
normally (`/exit` or Ctrl+D) to end the session; cleanup runs automatically.

For a scripted one-shot run (used for qualification, not required for everyday use),
add `-Prompt '<task text>'` to run non-interactively instead of opening the REPL.

### Finding the transcript and diff

Each run creates one directory under
`C:\Users\nicki\Projects\life-harness-sessions\<timestamp>\` — outside every git
repository — containing `session-config.json`, `session.stream.jsonl` (transcript),
`session.diff`, `session-result.json`, service logs, `cleanup.json`, and (whenever the
model calls Write) `write-evidence.log` — one line per create-only Write attempt,
accepted or rejected, with its normalized path and byte count, never the file content
itself. The path is also printed at the end of the run.

### Exiting safely

Just exit Claude Code. The launcher's `finally` block always stops the services and
Scheduled Tasks it started for this session and writes `cleanup.json`, even if Claude
Code exits non-zero or is interrupted.

## Context size

```powershell
.\b70-agent.ps1 -Worktree ... -ContextSize 32768
```

`-ContextSize` (2048–65536, default **32768**) sets `llama-server`'s `--ctx-size`
directly and tells ai-gateway (`SCOUT_CODING_LLAMA_CTX_SIZE`) the same value, so its
context-limit error messages report the real configured size instead of an assumed
one. Recorded in `session-config.json` evidence. Invalid, missing-range, or malformed
values are rejected before any service starts -- never silently clamped. The model
never selects or changes it.

Qualified profiles, from a live 8K/16K/32K/64K ladder (realistic multi-file
read/create/edit/correction task against the currently installed Qwen3-Coder-30B-A3B
Q4_K_M runtime on this exact host):

| Size  | Role | Result |
|-------|------|--------|
| 8192  | Rollback | Reproduces the original problem this feature exists to fix: a realistic correction-loop task hits `coding request exceeds llama-server context limit` (~20.6 GB GPU). |
| 16384 | Intermediate / conservative | Starts cleanly and handles several real tool-call turns, but the same richer task silently truncated (`truncated=1` in llama-server's own log) rather than failing cleanly -- not reliable for a full correction loop. |
| 32768 | **Normal default** | Completed the full realistic task (read 2 files, create 1, multi-case test, pass) with ~9 GB of GPU headroom remaining and no latency regression vs. 8K/16K. |
| 65536 | Opt-in, larger tasks | Also completed the full task cleanly, ~6 GB GPU headroom remaining (of ~32.5 GB dedicated VRAM on this host) -- not the default because 32768 already provides comfortable headroom for the realistic task shapes qualified so far; pick this only when a task specifically needs the extra room. |

This context-size interface is model-independent (llama-server model path/alias are
separate launcher variables); it has **not** been requalified for any other model.
Re-running this same ladder is required before trusting these numbers for a different
model, quantization, or backend.

- Starts `ai-gateway` and `anthropic-compat-gateway` fresh, scoped to this exact
  worktree and (if supplied) this exact approved test command; reuses `llama-server`
  if it is already healthy **and** already running with this session's requested
  `-ContextSize` (checked via `llama-server`'s own `/slots` endpoint) -- otherwise
  starts it fresh via the proven launch configuration, or fails closed
  (`context_size_mismatch_llama_server`) rather than silently handing the session a
  different context size than it asked for.
- Never commits or pushes. Never widens the tool set beyond `Read`, `Edit`, `Write`, and
  the one configured `Bash(<exact command>)`.
- `Write` is create-only: it can add a new UTF-8 text file inside the bound worktree,
  never overwrite, truncate, or replace an existing one. Enforced server-side in
  ai-gateway (`app.coding_write_tool`), which resolves and confines the requested path
  before performing the actual create itself with the OS's own atomic exclusive-create
  semantics — not by trusting Claude Code's own (otherwise unrestricted, overwrite-
  capable) native Write tool. Modifying an existing file still requires `Edit`.
- Does not manage services beyond what it itself started for this session; a
  pre-existing, unrelated `llama-server` is left exactly as found.
- Is not a general service manager, a Sprint Builder integration, or a persistent
  daemon — see `docs/` for the recovery-packet and review history behind this slice.

## Exit classifications

Printed as `CLASSIFICATION=<value>`: `host_rejected`, `worktree_rejected_<reason>`,
`worktree_not_clean`, `context_size_mismatch_llama_server`, `port_conflict_ai_gateway`,
`port_conflict_acgw`, `service_start_failed_<service>`, `service_health_failed_<service>`,
`session_completed`, `session_claude_code_nonzero_exit`.

## Tests

```powershell
Invoke-Pester -Script .\B70Agent.Tests.ps1
```

Covers host/worktree/allowlist validation and Scheduled Task process ownership with
mocks; requires no GPU or live services. The end-to-end service/Claude Code path is
exercised by the dogfood evidence referenced from the parent ticket, not by these
unit tests.
