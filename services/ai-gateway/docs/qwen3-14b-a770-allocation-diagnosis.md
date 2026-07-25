# Qwen3-14B on Arc A770 — allocation-failure diagnosis (manual, not CI)

`OpenVINO/Qwen3-14B-int4-ov` (rev `f66026cf`) loads onto the A770 but cannot
generate. This records why, so the question isn't reopened from scratch.

**Verdict: `qwen3_14b_blocked_driver_or_runtime`.** Do not adopt this package
on this machine. Qwen3-8B remains primary; Qwen2.5-Coder-14B remains the
working 14B option.

## The decisive fact

**Qwen2.5-Coder-14B generates 256 tokens successfully at a higher peak VRAM
(10303 MB) than the peak at which Qwen3-14B fails (9560 MB)** — same card,
driver, OpenVINO build, script and scheduler config. A failure occurring at
*lower* memory than a passing control cannot be a capacity problem.

| Model | Weights | 1 tok | 8 | 32 | 128 | 256 | Result | Peak VRAM |
|---|---|---|---|---|---|---|---|---|
| Qwen3-8B-int4 | 4.52 GiB | OK | OK | OK | OK | OK | **5/5** | 6771 MB |
| Qwen2.5-Coder-14B-int4 | 7.85 GiB | OK | OK | OK | OK | OK | **5/5** | 10303 MB |
| Qwen3-14B-int4 | 9.04 GiB | OK | FAIL | FAIL | FAIL | FAIL | **1/5** | 9560 MB |

Qwen3-14B emits exactly **one** token, then the pipeline is permanently
poisoned — every later call fails in ~0.014 s within that process.

## Failure signature

Inside `pipeline.generate()` at the decode step. Tokenization, chat-template
application and detokenization all succeed; VRAM always releases cleanly on
teardown (no leak).

```
[GPU] clFlush, error code: -5 CL_OUT_OF_RESOURCES
[CL ext] Can not allocate 76 bytes for USM Device
```

The stateful path additionally **hard-crashed the process**
(`0xC0000409`) several times — not always a catchable exception.

## What was ruled out

| Hypothesis | Verdict | Evidence |
|---|---|---|
| GPU memory capacity | **ruled out** | a 14B control passes at higher peak VRAM; failures occur with >2 GB free |
| 4 GiB max single allocation | **ruled out** | `GPU_ENABLE_LARGE_ALLOCATIONS=True` changes nothing; controls pass under the same cap |
| KV-cache reservation size | **ruled out** | `cache_size` 1/2/4 GiB all still fail past one token |
| KV-cache precision | **ruled out** | `u8` and `u4` both still fail |
| Scheduler tuning (`max_num_seqs`, prefix caching, batched tokens) | **ruled out** | every combination fails past one token |
| Driver | **ruled out** | installed 32.0.101.8861 is current; two models generate correctly on it |
| OpenVINO/GenAI build or venv contamination | **ruled out** | reproduced identically in a clean disposable venv (same 2026.2.1 — the latest stable) |
| Qwen3-14B package/graph on this GPU runtime | **remaining cause** | only this model fails, and only past the first token |

## Environment facts worth keeping

| Field | Value |
|---|---|
| GPU total memory (runtime-reported) | 15.559 GiB |
| Max single allocation | 4.000 GiB (`GPU_ENABLE_LARGE_ALLOCATIONS=False`) |
| Driver | 32.0.101.8861 |
| OpenVINO / GenAI | 2026.2.1-21919 / 2026.2.1.0-3123 |

**Production builds the pipeline as `LLMPipeline(model_path, "GPU")`** — two
arguments, no config — so it always runs the **stateful** pipeline. Passing any
`scheduler_config` switches to continuous batching. `SchedulerConfig.cache_size`
is in **GiB** (verified: `cache_size=2` produced exactly 2047.4 MB of `cl_mem`).

## Reproduce

```bash
python scripts/diagnose_gpu_model_fit.py \
  --model-path <model dir> --cache-size-gib 2 --output <ignored dir>/report.json
```

Exits non-zero when a model loads but fails to generate multiple tokens.
`--skip-generation` gives static footprint/headroom analysis without loading.

## Follow-ups (none applied here)

1. **A driver update is not justified.** Installed is current, no release note
   ties to this fault, and other models generate fine on it.
2. **A different quantization/export is justified** as the next experiment —
   the only lever consistent with the evidence (same `qwen3` architecture works
   at 8B; a different 14B export works at this scale). Needs its own ticket.
3. **Separate hardening ticket, independent of Qwen3-14B:** the production
   stateful path proved capable of hard-crashing the process rather than
   raising a catchable error. Evaluating a continuous-batching configuration
   for the coding lane is worth its own scoped change.
4. **`OpenVinoBackend.generate_chat_eval` should be removed** from the
   production backend. It was added for the Qwen3-14B thinking-mode bakeoff,
   is called by no endpoint, and this diagnosis showed the capability is fully
   reachable from standalone scripts driving `openvino_genai` directly — no
   product API needed. Left in place here only because this task forbids
   product changes.
