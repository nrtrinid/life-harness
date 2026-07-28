# Structured coding patch proposals (Coding Slice C4C)

An optional, **default-off** mode in which the local model returns a validated
structured patch proposal instead of calling Claude Code's `Edit` tool. It
exists for models that can reason about a change but do not reliably emit the
`Edit` tool call.

## Execution boundary

```
harness/Claude Code reads allowed files
  -> model returns ONE `local-patch-set` fenced JSON proposal
  -> scripts/local-patch/patch_set.py   parses + validates (pure, no I/O writes)
  -> scripts/local-patch/apply_patch_set.py  applies atomically
  -> deterministic evidence returned to the supervisor
```

**The gateways gain no new capability from this slice.** `ai-gateway` and ACGW
continue to translate and validate model output only. The gateway's entire
involvement is:

* a default-off setting, `SCOUT_ENABLE_STRUCTURED_CODING_PATCHES`; and
* an optional system-prompt section appended when that setting is on.

Everything that touches the filesystem lives in this directory, outside
`services/`, and is never imported by either gateway. There is no shell, no
`subprocess`, no Git, and no `eval`/`exec` anywhere in the executor — a test
asserts this against the parsed AST (not the prose) of both modules.

## Feature gate

| Setting | Default |
|---|---|
| `SCOUT_ENABLE_STRUCTURED_CODING_PATCHES` | `false` |

With the gate off the system prompt is byte-identical to the pre-C4C prompt,
the model is never told about patch proposals, and no executor is reachable
from any request path. The existing Read/Edit mode is untouched either way.

## Payload

~~~
```local-patch-set
{
  "edits": [
    {
      "file_path": "C:\\exact\\allowed\\file.ps1",
      "old_string": "exact existing text",
      "new_string": "exact replacement text"
    }
  ]
}
```
~~~

`occurrence` (1-based integer) is the only optional field. It is the
"validated occurrence selector" that permits an `old_string` appearing more
than once; without it a non-unique `old_string` is rejected.

## Limits

| Limit | Value |
|---|---|
| Edits per proposal | 4 |
| Unique files per proposal | 4 |
| `new_string` | 32 KiB |
| Total fenced payload | 64 KiB |

## Rejection rules (all fail closed)

Malformed JSON; unknown or missing top-level fields; unknown or missing edit
fields; non-string fields; empty `old_string`; oversized `new_string` or
payload; relative paths; path traversal; symlinks resolving outside the
allowlist; any file outside the task allowlist; non-existent files; binary
files (NUL byte); non-UTF-8 files; `old_string` absent; `old_string`
non-unique without an `occurrence` selector; `occurrence` out of range;
duplicate file/old-string pairs; overlapping replacements; zero fences;
multiple fences; unterminated fence; any non-whitespace prose outside the
fence.

No file creation, deletion, renaming, or mode changes exist in this slice.

## Semantics worth knowing

**All `old_string`s resolve against the original on-disk file**, never against
an intermediate state produced by a sibling edit in the same set. A patch set
is therefore order-independent, and a genuine collision is reported as an
overlap rather than as a confusing "not found".

**Line endings are preserved byte-for-byte.** Files are read as bytes, decoded
UTF-8, spliced as text, and written back as bytes with no newline translation.
A CRLF file stays CRLF; an LF file stays LF. No normalization is performed.

**Syntax validation is partial and deliberately so.** Resulting `.json` and
`.py` content is parsed in-process before any write. PowerShell is *not*
validated here, because doing so would require invoking an external
interpreter, which this boundary does not do. PowerShell parsing is the
supervisor's responsibility after application.

## Atomicity — what is and is not claimed

Before any write: every path is validated, every target read, every
`old_string` resolved, every resulting file built in full in memory, and the
safe syntax checks run. Only then does writing begin. If any of that fails,
**nothing is written**.

If a write fails partway through a multi-file set, every already-written file
is restored from its in-memory original and the failure is reported.

This is *not* filesystem-level transactionality. Specifically, it does not
survive process kill or power loss mid-write, it does not lock files against
concurrent external modification, and if a restore write itself fails the
evidence says `ROLLBACK INCOMPLETE` rather than pretending recovery
succeeded. The tested guarantee is: all-or-nothing under validation failure,
and best-effort in-memory restore under write failure.

## Usage

```powershell
python scripts/local-patch/apply_patch_set.py `
  --proposal model_output.txt `
  --allow "C:\exact\allowed\one.ps1" `
  --allow "C:\exact\allowed\two.ps1" `
  --dry-run
```

Exit codes: `0` applied (or validated under `--dry-run`), `2` rejected during
validation (nothing written), `3` failed during application (rollback
attempted, see evidence).

## Tests

```powershell
python -m pytest scripts/local-patch/test_patch_set.py -q
```

The symlink-escape test skips automatically where symlink creation requires
elevation.

## Observed model behaviour (Qwen3-8B, real A770 runs)

**Small concrete task — works.** Given two small config files and two exact
value changes, the model read both files sequentially and returned a
well-formed proposal that validated and applied cleanly
(`alpha.cfg=1, beta.cfg=1`). This is notable: the same model has never
reliably produced a working `Edit` tool call for a comparable task.

**Line-number leak.** In one run the model copied the harness's line-numbered
Read output (`"2\tstatus=before"`) into `old_string`, producing invalid JSON.
The prompt contract now states explicitly that line numbers are display only
and that the fence body must be valid JSON. Harnesses that feed Read results
back to the model in structured-patch mode should prefer raw file text over
line-numbered text.

**Large multi-file task — anchors are the failure mode.** On the
`Resolve-LocalAgentTask` acceptance task the model produced a structurally
perfect proposal — one fence, valid JSON, correct schema, correct absolute
paths, plausible PowerShell — but used *the text it intended to create* as
`old_string` for both edits rather than text already present in the files.
Every anchor was therefore absent and the executor rejected the set with
nothing applied.

That is a meaningful shift in where the model fails. Before C4C it could not
emit a machine-readable edit at all; with C4C it emits a clean, parseable
patch whose *replace-anchor semantics* are wrong. The gap is now anchor
selection on large files, not output format. Note also that the executor's
fail-closed behaviour is what surfaced this cleanly: an incorrect patch
changed nothing rather than corrupting two files.
