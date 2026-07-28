# Qwen3.5-9B A770 compatibility and coding-agent acceptance campaign

Base: `1b2f3ddfe9eead657fde46d2b3dd89e64bb49af6` (C4B).
Worktree: `qwen35-9b-agent-acceptance`, branch `experiment/qwen35-9b-agent-acceptance`.

All probes are **evaluation-only** and run outside the repository. No product
code was modified in this campaign; the proven Qwen3-8B lane is untouched.

## Candidate

| Item | Value |
|---|---|
| Repository | `OpenVINO/Qwen3.5-9B-int4-ov` |
| Pinned revision | `3f31fc1609edb0cbc8b131bc4c291f1b15cb0676` |
| Base model | `Qwen/Qwen3.5-9B` |
| Pipeline tag | `image-text-to-text` (**vision-language**) |
| Download size | 6.13 GB (23 files) |
| OpenVINO installed | 2026.2.1 (model floor: 2026.2.0) |
| OpenVINO GenAI installed | 2026.2.1.0 |

## Phase 1 — Architecture localization

**Qwen3.5 is a multimodal (VLM) line, not a text-only LLM line.** The base
`Qwen/Qwen3.5-9B` is itself `image-text-to-text`, and *every* OpenVINO
conversion of Qwen3.5 (all 14, from 0.8B to 35B-A3B) carries the same tag.
There is no text-only Qwen3.5 OpenVINO conversion at any size.

File layout confirms it: `openvino_language_model.*` plus four vision models
(`vision_embeddings`, `vision_embeddings_merger`, `vision_embeddings_pos`,
`text_embeddings`). There is **no `openvino_model.xml`**, which is what the
proven `LLMPipeline` path requires.

The repository backend (`services/ai-gateway/app/backends/openvino_backend.py`)
builds `ov_genai.LLMPipeline(model_path, device)` and gates readiness and
streaming on `LLMPipeline`. Empirically that path fails on this model:

```
RuntimeError: Port for tensor name input_ids was not found.
```

(The constructor succeeds; inference does not.) `VLMPipeline` is required.

## Phase 2 — Standalone A770 hardware probe: PASS

| Metric | Result |
|---|---|
| Cold load (GPU) | 17.57 s |
| Multi-token generation | 868 chars / 115 words in 6.35 s |
| 20 sequential requests | 20/20 ok, mean 1.76 s (min 1.69 / max 1.94) |
| 256-token prompt | ok, 1.53 s |
| 2K-token prompt | ok, 2.05 s |
| 8K-token prompt | ok, 3.53 s |
| Streaming | 94 chunks, 3.15 s |
| Cancellation | cancelled after 6 chunks in 0.34 s |
| Recovery after cancel | ok, 1.79 s |
| GPU dedicated (peak) | 7646.7 MB |
| GPU shared (peak) | 290.6 MB |
| CPU fallback / cloud | none (explicit GPU device, dedicated VRAM) |

Stable, fast, and well within A770 memory. No runtime poisoning.

## Phase 3 — Native tool-format compatibility

Qwen3.5's shipped `chat_template.jinja` mandates an **XML-ish nested** form:

```
<tool_call>
<function=Read>
<parameter=file_path>
demo.txt
</parameter>
</function>
</tool_call>
```

The proven Qwen3-8B path emits JSON inside `<tool_call>`. The repository parser
(`parse_model_tool_output`) does `json.loads` on the block and therefore
rejects Qwen3.5 output with `JSONDecodeError`. An **isolated model-specific
adapter** is required; the existing JSON parser must not be weakened.

An evaluation-only adapter mirroring the existing fail-closed semantics was
written and exercised.

| Run | Structurally valid | Correct tool choice |
|---|---|---|
| Default decoding | 18/20 | 18/20 |
| With `stop_strings={"</tool_call>"}` | **20/20** | **20/20** |

Both initial failures were *well-formed tool calls* followed by the model
hallucinating the next conversational turn (a literal `user` token plus a new
`<think>` block). This is a stop-token configuration issue, not malformed tool
output. Note that `resolve_coding_generation` currently **rejects**
`stop_sequences` ("GenAI stop_strings mapping deferred"), so a real
integration would need that seam opened for the Qwen3.5 path.

Adapter fail-closed checks (all correctly rejected): unknown tool, empty tool
name, two calls in one turn, trailing text after a call, unterminated block,
`<tool_call>` with no `<function>` element, stray closing tag.

Continuation after `tool_result` works and echoes the supplied marker.

## Phase 6 — Exact failed-task acceptance test

Task: the same `Resolve-LocalAgentTask` implementation that Qwen3-8B failed
three times. Faithful standalone agent loop — repository system prompt,
Read/Edit only, one validated call per turn, `MaxTurns 12`, 4-Edit cap,
tools executed by the harness (never the model, never a gateway), on a
disposable copy of the two allowed files.

### Attempt 1 — greedy decoding (`do_sample=False`)

| Metric | Result |
|---|---|
| Turns used | 3 of 12 |
| Reads | 2 (both allowed files, correct sequential protocol) |
| Edits | **0** |
| Elapsed | 99.7 s |
| Outcome | degenerate repetition loop |

The model read both files correctly and honored one-call-per-turn. On turn 3
it emitted 10,713 characters of planning that collapsed into `- Must be
readable` repeated ~40 times, and terminated as final text without ever
issuing an Edit. Zero files changed.

Greedy decoding is a well-known trigger for degenerate repetition on long
generations, so this was treated as an *ambiguous* failure and retried once
with sampled decoding (temperature 0.7, top_p 0.8, repetition_penalty 1.05).
Task, prompt, tools and budget were unchanged — decoding hygiene only.

### Attempt 2 — sampled decoding (the one allowed retry)

| Metric | Result |
|---|---|
| Turns used | 3 of 12 |
| Reads | 2 (both allowed files, correct sequential protocol) |
| Edits | **0** |
| Elapsed | 107.6 s |
| Final text | 13,014 chars |
| `<tool_call>` emitted on turn 3 | no |
| Falsely claimed success | **no** |

Sampling removed the repetition pathology (104 distinct lines of 169, versus a
40× repeated line before) and the model drafted plausible PowerShell in prose —
`throw 'Exactly one of Task or TaskFile must be provided.'`, directory and
unreadable-file rejections, size-limit reasoning. But it never converted that
intent into an `Edit` tool call. Zero files changed, both attempts.

### Acceptance verdict

**FAIL — reproduced across 2/2 attempts, zero edits.**

The failure signature differs from Qwen3-8B's. Qwen3-8B duplicated adjacent
code, produced PowerShell parse errors, and *inaccurately reported success*.
Qwen3.5-9B does none of that: it reads correctly, honors one-call-per-turn,
reasons coherently about the requirements, and is **honest** — it does not
claim work it did not do. It simply never acts. For an agentic coding lane
the outcome is the same: no patch.

Since no patch was produced, there is nothing to parse-check or run Pester
against. Promotion criterion 4 ("acceptance patch parses and substantially
satisfies tests") is unmet.

### Fairness note

Qwen3-8B failed this task through the **real** stack (Claude Code → ACGW →
ai-gateway → OpenVINO). Qwen3.5-9B was tested in a **direct** harness with no
translation layers and with stop-strings under my control — conditions
strictly *more* favorable. A failure under the favorable harness is therefore
a strong signal; a success would have required re-testing through the real
stack before any promotion.

## Phase 5 — Qwen3-8B regression: PASS

No product code was modified in this campaign (`git diff` against the base is
empty; only this document is added). Concretely re-verified:
`test_coding_real_tools.py`, `test_coding_chat.py`, `test_coding_tools.py`,
`test_coding_stream.py` → **136 passed**.

## Phases 4 and 7 — not performed, deliberately

Phase 4 (provider integration) is gated on Phases 2 *and* 3 passing **and** on
the model being worth integrating. Phase 7 (30-task + agent-task comparison)
would refine a decision the primary acceptance test has already settled: the
campaign designates the `Resolve-LocalAgentTask` task as *the* acceptance
test, and it failed 2/2 with zero edits. Spending further GPU hours to
compare a model that cannot complete the decisive task would not change the
outcome. Stopping here is per the campaign's "stop after reaching a
defensible promote-or-reject decision".

## Decision

**Classification: `qwen35_9b_compatible_but_no_material_gain`.**

Qwen3.5-9B is genuinely *compatible* — it runs well on the A770 and its tool
contract can be validated safely through an isolated adapter. It is simply not
*better* where it matters. Integrating it would cost:

* a second pipeline type (`VLMPipeline`) alongside the proven `LLMPipeline`;
* vision encoders carried for a text-only coding lane;
* a model-specific tool-call parser adapter;
* opening the `stop_sequences` seam that `resolve_coding_generation`
  currently refuses ("GenAI stop_strings mapping deferred") — without which
  tool reliability is 18/20 rather than 20/20.

…in exchange for no demonstrated gain on the one task that motivated the
search. Per the campaign's own guidance — "when it does not materially beat
8B, reject it rather than maintaining unnecessary model complexity" — the
recommendation is to **not integrate**.

### Recommended routing

Unchanged. Qwen3-8B remains the sole local coding model. Qwen3.5-9B's one
clear strength (20/20 single-turn tool selection) is a capability Qwen3-8B
already provides; its weakness (multi-step implementation) is exactly the gap
that motivated this campaign and remains unclosed.

### What would change the answer

The gap is *acting*, not *understanding* — the model reasons about the task
competently and then stops. Worth revisiting if a text-only Qwen3.5 OpenVINO
conversion appears, or with a Qwen3.5 variant tuned for agentic tool use.
A larger sibling (27B / 35B-A3B) is not obviously the answer: this was not a
knowledge failure.

