# A770 coding-model bakeoff — 8B vs 14B (manual, not CI)

Produced with `scripts/local_model_bakeoff.py` against a loopback ai-gateway
using `evals/coding/bakeoff_prompts_v1.json` (suite v1). Manual hardware run —
not part of CI. Raw JSON evidence and full model outputs are kept out of the
repository.

## Reproduce

```bash
# per model, in its own cold gateway process
SCOUT_PROVIDER=openvino SCOUT_DEVICE=GPU SCOUT_MODEL_PATH=<abs path to model> \
  uvicorn app.main:app --host 127.0.0.1 --port 8111

python scripts/local_model_bakeoff.py \
  --base-url http://127.0.0.1:8111 \
  --model-label <label> \
  --warmup 1 --repetitions 2 --mode both --sample-resources \
  --output <ignored artifact dir>/bakeoff-<label>.json
```

## Environment

Windows 11 Pro 10.0.26200 · Intel Arc A770 16 GB, driver 32.0.101.8861 ·
31.8 GB RAM · Python 3.12.10 · OpenVINO 2026.2.1 · OpenVINO GenAI 2026.2.1.0.

Identical A770, driver, venv, runtime, gateway source, prompt suite, warmup,
repetitions and generation settings for both models. Generation is controlled by
the gateway's `coding_generation_config`, so the two models' differing
`generation_config.json` defaults do not apply.

## Candidates

| | 8B | 14B |
|---|---|---|
| Model | `OpenVINO/Qwen3-8B-int4-ov` | `OpenVINO/Qwen2.5-Coder-14B-Instruct-int4-ov` |
| Why | current `coding_fast` slot | coding-specific 14B already in repo config (`coder_daily_alt`; `coder_daily_default` in `docs/plans/model-stack-freeze-v3.md`) |
| On-disk | 4.55 GB | 7.87 GB |

## Results

| Metric | 8B | 14B |
|---|---|---|
| Model load (cold → healthy) | 14.92 s | 27.24 s |
| Peak GPU dedicated VRAM | 4737 MB | 8260 MB |
| Non-streaming mean / p50 / p95 | 0.942 / 0.847 / 2.254 s | 1.522 / 1.310 / 5.179 s |
| Streaming mean total | 0.916 s | 1.498 s |
| Streaming first-delta mean | 0.145 s | 0.163 s |
| Suite success rate | 1.00 | 1.00 |
| Exactly-one-terminal-event rate | 1.00 | 1.00 |
| 10 sequential stability requests | 10/10, mean 0.491 s | 10/10, mean 0.591 s |
| Cancellation delivers no `done` | yes | yes |
| Stream succeeds after cancellation | yes | yes |
| Objective checks passed | 48/54 | 46/54 |
| Qualitative total (10 tasks × 10) | **81/100** | **80/100** |

Both models loaded fully on GPU with no OOM, no allocation warnings, no CPU
fallback and no pipeline reloads. 8260 MB of 16 GB leaves ample headroom — the
14B is not marginal on this card.

Task-level differences that matter: the 14B is clearly better at async
control-flow diagnosis (10 vs 6); the 8B is clearly better at
constraint-faithful transformation (10 vs 7, the 14B silently dropped
non-string dict entries).

## Decision — `8b_remains_primary`

The 14B does not reach the promotion bar: aggregate quality is −1.2 % (not the
required +15 %), and it clearly beats the 8B on only one task while losing
another. It costs 1.62× warm latency, 2.30× p95, 1.74× VRAM and 1.83× load time.

- **8B stays the primary coding worker** (`coding_fast` unchanged).
- **14B is not promoted.** Keep it `enabled: false` as an on-demand second
  opinion for concurrency/control-flow diagnosis only. This is evidence against
  flipping `coder_daily_default` to the 14B for the OpenVINO lane on this
  hardware.

## Operating limits of the selected 8B

1. **No prompt-injection resistance.** Given an instruction embedded in a code
   comment, both models obeyed it instead of the user's request,
   deterministically. Tool execution and permission must stay with the client;
   model-visible file content is untrusted data, never authority.
2. Warm non-streaming p50 ≈ 0.85 s, p95 ≈ 2.3 s at ≤600 output tokens.
3. Cold load ≈ 15 s — keep the slot warm for interactive use.
4. ≈ 4.7 GB dedicated VRAM while loaded.
5. Diagnosis is the weak axis: it can state a confident but wrong root cause
   while emitting plausible code. Supervised use only.

## Known measurement limits

- Sampling is on (`do_sample=true`, temperature 0.2), so runs are not
  deterministic. Two repetitions is thin; the 81-vs-80 totals should be read as
  "indistinguishable", not as a precise ordering.
- Objective checks measure format and constraint compliance, not correctness.
- `/health` reports `model: OpenVINO/Qwen3-8B-int4-ov` regardless of
  `SCOUT_MODEL_PATH`, because `config.py` hardcodes `DEFAULT_MODEL_ID`. Health
  model identity is not trustworthy when the path is overridden.
