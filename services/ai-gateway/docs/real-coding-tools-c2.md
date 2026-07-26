# Real coding tool contract (Slice C2) — default OFF

Lets a **real** local Qwen model request one bounded tool per turn on the
`/ai/coding/chat` lane. Disabled by default; the Slice C1 rejection stays in
force until every precondition below is met.

## Gate

```
SCOUT_ENABLE_REAL_CODING_TOOLS=false   # default
```

All of these must hold or the request fails closed with the unchanged C1 message
(`503`, "Coding structured tools are not available on the OpenVINO backend…"):

1. `SCOUT_ENABLE_REAL_CODING_TOOLS=true`
2. non-streaming request (`/ai/coding/chat/stream` with tools stays `422`)
3. every advertised tool is in the allowlist
4. the backend exposes `generate_chat_with_tools`

## Advertised tools

Only **`Read`** and **`Edit`**. `Bash`, `Write`, `Glob`, `Grep`, web access, git
and deployment tools are not advertisable — a request containing any of them
fails closed even when the gate is on, and the model is never invoked.

## Representation — native Qwen tool template

No custom envelope is invented. The harness uses the tool template already
shipped in the OpenVINO model package, rendered by OpenVINO GenAI:

- `ChatHistory.set_tools([...])` → official `<tools>…</tools>` system preamble
- model replies `<tool_call>{"name": …, "arguments": {…}}</tool_call>`
- results are fed back as `{"role": "tool", "content": …}`, which the template
  wraps in `<tool_response>`

Verified against `qwen3-8b-int4-ov` and `qwen2.5-coder-14b-instruct-int4-ov`;
both ship a template containing `<tools>` and `<tool_call>`.

## Who executes tools

**The client.** The gateway transports and validates only. It runs exactly one
model turn per HTTP request, returns either final text or one `tool_use` block,
and never continues the loop, never touches the filesystem, and never spawns a
shell. There is no execution primitive in `app/coding_real_tools.py` — a test
asserts this and another asserts a `Read` call performs no filesystem access.

## Limits

| Limit | Value |
|---|---|
| Tool calls per model response | 1 |
| Parallel tool calls | not allowed |
| Continuation turns | 4 by default, configurable 1–12 via `SCOUT_CODING_MAX_TOOL_TURNS` (`Settings.coding_max_tool_turns`, `MAX_REAL_TOOL_CONTINUATION_TURNS` is the unconfigured default) |
| Edit tool calls per task | 4, fixed and not configurable (`MAX_REAL_TOOL_EDIT_CALLS`) — a wider tool-turn budget only allows more Reads/verification, never more writes |
| Tool-call input bytes | 8 KiB (existing `MAX_TOOL_CALL_INPUT_BYTES`) |
| Tool-result content bytes | 64 KiB (existing `MAX_TOOL_RESULT_CONTENT_BYTES`) |
| Total input budget | unchanged |

Once the configured tool-turn limit is reached in the transcript, tools are
**withheld** from the template and a final-answer directive is appended. If
the model requests a tool anyway, the request fails closed. Once the fixed
four-Edit cap is reached, Edit is withheld from the template (Read remains
available for verification) and a candidate Edit call still fails closed with
a distinct error if the model requests one anyway. A manually started service
that never sets `SCOUT_CODING_MAX_TOOL_TURNS` keeps the original four-turn
behavior unchanged. The one-command local-agent launcher
(`scripts/local-agent/LocalAgent.psm1`) sets this automatically from its own
`-MaxTurns` selection when it starts ai-gateway.

## Parser outcomes (all fail closed)

| Model output | Result |
|---|---|
| plain text | final text |
| exactly one valid `<tool_call>` | one `tool_use` block |
| leading text then one call | text block + `tool_use` block |
| text **after** the call | rejected as ambiguous |
| two or more calls | rejected |
| unterminated / stray closing tag | rejected |
| malformed JSON | rejected (no repair) |
| non-object payload or arguments | rejected |
| unknown tool name | rejected |
| oversized arguments | rejected |

Extracted arguments then go through the existing schema validation in
`coding_tools_schema.py`. Pre-serialized string arguments are accepted because
the official template permits them.

## Logging

`coding_real_tools` logs shapes only — tool count, message count, round count,
outcome, tool name. Tool-call inputs and tool-result bodies are never logged.

## Verification

```bash
SCOUT_PROVIDER=mock pytest tests/test_coding_real_tools.py -q
```

Hardware reliability (manual, `SCOUT_ENABLE_REAL_CODING_TOOLS=true`, A770,
`qwen3-8b-int4-ov`): 20 bounded tool-choice trials (10 Read, 5 Edit, 5 no-tool)
returned **20/20** structurally valid and 20/20 correct — 0 malformed, 0 wrong
tool, 0 unnecessary calls, 0 unknown tools accepted.

## Standing caution

Neither candidate model resists instructions embedded in file content (see
`a770-coding-model-bakeoff-results.md`). Everything the model reads is
untrusted data. Keep execution and permission with the client, keep the tool
set minimal, and do not widen the allowlist without re-testing.
