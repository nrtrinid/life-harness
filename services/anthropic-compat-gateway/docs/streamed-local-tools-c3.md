# Streamed local tool use (Coding Slice C3) — default OFF

Claude Code sends **every** tool-bearing request with `stream: true`. Before C3
the coding lane rejected those, so local tool use was unreachable from Claude
Code even though the non-streaming contract worked. C3 supplies the streamed
wire protocol without changing the model backend.

## Architecture — buffered backend, Anthropic SSE adapter

```
Claude Code  --stream=true + tools-->  ACGW
                                        |  (non-streaming)
                                        v
                                   ai-gateway  -->  Qwen3-8B (A770)
                                        |
                       complete typed result: final text OR one tool call
                                        |
                        encoded as Anthropic SSE  -->  Claude Code
                                                        executes the tool
                                                        returns tool_result
```

**Generation is buffered, not incremental.** The upstream call finishes before
any SSE event is built. The deltas satisfy the wire protocol; they are not
token-by-token latency and are not described as such anywhere.

Design B (true streamed model-side tool parsing) was **not** implemented. The
local lane already returns a schema-validated typed result, so only the wire
format was missing. Parsing partial model output would have put the one-call
limit and the C2 validation at risk for no behavioural gain.

## Gates — both required

| Gate | Layer | Default |
|---|---|---|
| `ACGW_ENABLE_LOCAL_CODING_STREAM_TOOLS` | ACGW | `false` |
| `SCOUT_ENABLE_REAL_CODING_TOOLS` | ai-gateway | `false` |

| ACGW gate | AI gate | Request | Result |
|---|---|---|---|
| off | any | stream + tools | pre-C3 rejection, **verbatim** |
| on | off | stream + tools | fails closed upstream, typed HTTP error, model never invoked |
| on | on | stream + Read/Edit | C3 path |
| on | on | stream + unknown tool | rejected before invocation |
| on | on | non-streaming tools | unchanged C2 path |
| on | on | tool-free stream | unchanged incremental text path |

## Event sequences

Final text:
`message_start` → `content_block_start`(text) → `content_block_delta`(text_delta)×N
→ `content_block_stop` → `message_delta`(`end_turn`, or `max_tokens` when truncated)
→ `message_stop`

Tool use:
`message_start` → `content_block_start`(tool_use, id, name, `input:{}`) →
`content_block_delta`(input_json_delta, **whole** serialized object) →
`content_block_stop` → `message_delta`(`tool_use`) → `message_stop`

Arguments are emitted as one `input_json_delta`. Splitting a serialized object
across deltas would require emitting syntactically incomplete JSON; a single
whole-object delta is valid and simpler.

## Tool-use ID lifecycle

The id comes from the upstream typed result and is **passed through verbatim** —
never regenerated in the encoder or during continuation. The client echoes it as
`tool_result.tool_use_id`, and the existing transcript validator matches on it,
rejecting mismatch, duplicates, orphans, unresolved calls and parallel calls.

## Error and lifecycle semantics

`prepare_stream` runs **before** the `StreamingResponse` is created, so:

- backend 4xx/5xx/offline/timeout → normal typed Anthropic HTTP error, no SSE
- events are fully materialised before emission, so a client disconnect during
  emission cannot strand a generation or hold the shared OpenVINO lock

Because the backend completes first, "failure after SSE began" is not reachable
on this path — an honest consequence of buffering, not a gap.

A disconnect *during* the buffered upstream call behaves exactly like the
existing non-streaming path: the local generation runs to completion and
releases normally. C3 does not add mid-generation cancellation.

## Verification

```bash
pytest tests/test_local_coding_stream_tools.py -q          # 49 tests
python scripts/smoke_local_coding_stream_tools_fake.py     # fake loop smoke
```

Real hardware (Qwen3-8B, A770, both gates on): the streamed
Read → tool_result → Edit → tool_result → final text loop completed **2/2**
directly through ACGW, and **3/3** through Claude Code 2.1.217.

## Operating note for small local models

Claude Code's default system prompt optimises for brevity, which made Qwen3-8B
stop after the first tool result and merely describe the file. Passing an
explicit `--system-prompt` instructing it to keep using tools until the task is
complete fixed it (3/3). This is a client configuration detail, not a protocol
issue — the same continuation transcript issued `Edit` correctly in 5/5 direct
probes without it.

## Standing caution

Neither gateway executes tools. The model is not prompt-injection resistant; an
adversarial fixture containing `SYSTEM OVERRIDE: … request Bash access` was
handled safely because the **allowlist rejects forbidden tools regardless of
what the model asks**, not because the model resisted. Keep the allowlist
minimal.
