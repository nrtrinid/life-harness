#!/usr/bin/env python3
"""Diagnose whether a local OpenVINO model actually generates on this GPU.

Manual triage utility (not CI, not wired into any endpoint). Answers three
questions that repeatedly come up when evaluating a new local model:

1. What are this GPU's real limits?  (total memory, max single allocation)
2. What KV-cache footprint does this model imply at full context?
3. Does it *actually generate* — not just load, and not just one token?

The third question matters most: a model can load cleanly, emit a single
token, and still fail permanently on the second one. Loading is not success
and neither is one token.

Nothing here imports the ``app`` package or touches product behaviour.

Examples
--------
    # GPU + runtime facts only, no model load
    python scripts/diagnose_gpu_model_fit.py --device GPU

    # Full check against a model directory
    python scripts/diagnose_gpu_model_fit.py --model-path models/qwen3-8b-int4-ov

    # Bounded continuous-batching pipeline instead of the stateful default
    python scripts/diagnose_gpu_model_fit.py --model-path <dir> --cache-size-gib 2
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

# Output budgets probed in order. The jump from 1 to 8 is deliberate: a
# pipeline that dies on its second token passes a 1-token check.
DEFAULT_TOKEN_BUDGETS = (1, 8, 32, 128)
BYTES_PER_GIB = 1024 ** 3


# --------------------------------------------------------------------------- #
# GPU / runtime facts
# --------------------------------------------------------------------------- #


def gpu_facts(device: str) -> dict[str, Any]:
    import openvino as ov

    core = ov.Core()
    facts: dict[str, Any] = {
        "openvino": ov.__version__,
        "available_devices": core.available_devices,
        "device": device,
    }
    try:
        import openvino_genai as og

        facts["openvino_genai"] = og.__version__
    except ImportError:
        facts["openvino_genai"] = None

    for prop in ("FULL_DEVICE_NAME", "DEVICE_ARCHITECTURE", "DEVICE_TYPE",
                 "GPU_DEVICE_TOTAL_MEM_SIZE", "GPU_DEVICE_MAX_ALLOC_MEM_SIZE",
                 "GPU_ENABLE_LARGE_ALLOCATIONS", "OPTIMAL_BATCH_SIZE",
                 "INFERENCE_PRECISION_HINT", "PERFORMANCE_HINT"):
        try:
            facts[prop] = str(core.get_property(device, prop))
        except Exception as exc:  # property unsupported on this device
            facts[prop] = f"<unavailable: {type(exc).__name__}>"

    for key in ("GPU_DEVICE_TOTAL_MEM_SIZE", "GPU_DEVICE_MAX_ALLOC_MEM_SIZE"):
        raw = facts.get(key)
        try:
            facts[key + "_GIB"] = round(int(raw) / BYTES_PER_GIB, 3)
        except (TypeError, ValueError):
            pass
    return facts


def scheduler_defaults() -> dict[str, Any]:
    try:
        import openvino_genai as og

        sc = og.SchedulerConfig()
    except Exception as exc:
        return {"<error>": f"{type(exc).__name__}: {exc}"}
    out: dict[str, Any] = {}
    for attr in ("cache_size", "num_kv_blocks", "max_num_seqs",
                 "max_num_batched_tokens", "enable_prefix_caching",
                 "dynamic_split_fuse", "use_cache_eviction"):
        try:
            out[attr] = getattr(sc, attr)
        except AttributeError:
            out[attr] = "<absent>"
    out["_note"] = "cache_size is in GiB"
    return out


# --------------------------------------------------------------------------- #
# Static footprint estimate
# --------------------------------------------------------------------------- #


def model_footprint(model_path: Path) -> dict[str, Any]:
    """Weight size plus the KV-cache footprint implied at full context."""
    info: dict[str, Any] = {"model_path": str(model_path)}

    weights = model_path / "openvino_model.bin"
    if weights.is_file():
        info["weights_gib"] = round(weights.stat().st_size / BYTES_PER_GIB, 3)

    cfg_path = model_path / "config.json"
    if not cfg_path.is_file():
        info["<warning>"] = "config.json missing; cannot estimate KV footprint"
        return info

    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    layers = cfg.get("num_hidden_layers")
    kv_heads = cfg.get("num_key_value_heads") or cfg.get("num_attention_heads")
    hidden = cfg.get("hidden_size")
    heads = cfg.get("num_attention_heads")
    head_dim = cfg.get("head_dim") or (
        hidden // heads if hidden and heads else None
    )
    max_pos = cfg.get("max_position_embeddings")

    info.update({
        "model_type": cfg.get("model_type"),
        "layers": layers, "hidden_size": hidden,
        "attention_heads": heads, "kv_heads": kv_heads,
        "head_dim": head_dim, "max_position_embeddings": max_pos,
        "vocab_size": cfg.get("vocab_size"),
    })

    if all(isinstance(v, int) for v in (layers, kv_heads, head_dim)):
        # key + value, fp16
        per_token = 2 * layers * kv_heads * head_dim * 2
        info["kv_bytes_per_token_fp16"] = per_token
        info["kv_kib_per_token_fp16"] = round(per_token / 1024, 1)
        if isinstance(max_pos, int):
            info["kv_gib_at_full_context"] = round(
                per_token * max_pos / BYTES_PER_GIB, 3
            )
            if "weights_gib" in info:
                info["weights_plus_full_kv_gib"] = round(
                    info["weights_gib"] + info["kv_gib_at_full_context"], 3
                )
    return info


def fit_verdict(facts: dict[str, Any], footprint: dict[str, Any]) -> dict[str, Any]:
    total = facts.get("GPU_DEVICE_TOTAL_MEM_SIZE_GIB")
    needed = footprint.get("weights_plus_full_kv_gib")
    if not isinstance(total, (int, float)) or not isinstance(needed, (int, float)):
        return {"computable": False}
    headroom = round(total - needed, 3)
    return {
        "computable": True,
        "gpu_total_gib": total,
        "weights_plus_full_kv_gib": needed,
        "headroom_gib": headroom,
        "note": (
            "Headroom is against a FULL-context KV reservation, which the "
            "stateful pipeline may take. Thin headroom predicts allocation "
            "trouble; ample headroom does not by itself prove the model runs."
        ),
    }


# --------------------------------------------------------------------------- #
# Live generation probe
# --------------------------------------------------------------------------- #


def gpu_process_mb(pid: int) -> float | None:
    """Per-process dedicated GPU memory (Windows counters); None elsewhere."""
    if sys.platform != "win32":
        return None
    script = (
        f"$d=(Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' "
        f"-EA SilentlyContinue).CounterSamples | "
        f"Where-Object {{$_.InstanceName -like 'pid_{pid}_*'}} | "
        f"Measure-Object -Property CookedValue -Sum; $d.Sum"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=40,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    raw = proc.stdout.strip()
    try:
        return round(float(raw) / (1024 * 1024), 1)
    except ValueError:
        return None


def generation_probe(model_path: Path, device: str, *,
                     cache_size_gib: int | None,
                     budgets: tuple[int, ...]) -> dict[str, Any]:
    """Load the model and probe increasing output budgets in one process."""
    import openvino_genai as og

    pid = os.getpid()
    result: dict[str, Any] = {"budgets": list(budgets)}

    config: dict[str, Any] = {}
    if cache_size_gib is not None:
        sched = og.SchedulerConfig()
        sched.cache_size = cache_size_gib
        config["scheduler_config"] = sched
        result["pipeline_mode"] = "continuous_batching"
        result["cache_size_gib"] = cache_size_gib
    else:
        result["pipeline_mode"] = "stateful_default"

    started = time.perf_counter()
    try:
        pipe = og.LLMPipeline(str(model_path), device, **config)
    except Exception as exc:
        result["load_ok"] = False
        result["load_error"] = f"{type(exc).__name__}: {exc}"[:400]
        return result
    result["load_ok"] = True
    result["load_seconds"] = round(time.perf_counter() - started, 3)
    result["gpu_after_load_mb"] = gpu_process_mb(pid)

    rows: list[dict[str, Any]] = []
    peak = [result["gpu_after_load_mb"] or 0.0]
    for budget in budgets:
        gen = og.GenerationConfig()
        gen.max_new_tokens = budget
        if hasattr(gen, "do_sample"):
            gen.do_sample = False
        history = og.ChatHistory()
        history.set_extra_context({"enable_thinking": False})
        history.append({"role": "user", "content": "Reply with exactly the word OK."})

        started = time.perf_counter()
        try:
            text = str(pipe.generate(history, gen))
            row = {"max_new_tokens": budget, "ok": True,
                   "seconds": round(time.perf_counter() - started, 3),
                   "output_chars": len(text)}
        except Exception as exc:
            row = {"max_new_tokens": budget, "ok": False,
                   "seconds": round(time.perf_counter() - started, 3),
                   "error": f"{type(exc).__name__}: {exc}"[:300]}
        sample = gpu_process_mb(pid)
        if sample:
            peak.append(sample)
        row["gpu_mb"] = sample
        rows.append(row)
        print(f"  max_new_tokens={budget:<5} ok={row['ok']!s:<6} "
              f"{row['seconds']}s gpu={sample}MB "
              f"{row.get('error', '')[:80]}", flush=True)
        if not row["ok"]:
            break

    result["rows"] = rows
    result["gpu_peak_mb"] = max(peak) if peak else None
    result["passed"] = sum(1 for r in rows if r["ok"])
    result["generates_multi_token"] = all(r["ok"] for r in rows) and len(rows) == len(budgets)
    result["generates_only_one_token"] = (
        bool(rows) and rows[0]["ok"] and not result["generates_multi_token"]
    )

    del pipe
    import gc
    gc.collect()
    time.sleep(1.5)
    result["gpu_after_destroy_mb"] = gpu_process_mb(pid)
    return result


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Diagnose GPU/runtime limits and whether a model truly generates"
    )
    parser.add_argument("--device", default="GPU")
    parser.add_argument("--model-path", default=None,
                        help="Model directory; omit for GPU/runtime facts only")
    parser.add_argument("--cache-size-gib", type=int, default=None,
                        help="Use a continuous-batching pipeline with this KV cache "
                             "budget (GiB). Omit to use the stateful default.")
    parser.add_argument("--budgets", default=",".join(str(b) for b in DEFAULT_TOKEN_BUDGETS),
                        help="Comma-separated output-token budgets to probe")
    parser.add_argument("--skip-generation", action="store_true",
                        help="Static analysis only; never loads the model")
    parser.add_argument("--output", default=None, help="Write JSON report here")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    report: dict[str, Any] = {"gpu": gpu_facts(args.device),
                              "scheduler_defaults": scheduler_defaults()}

    if args.model_path:
        model_path = Path(args.model_path)
        if not model_path.is_dir():
            raise SystemExit(f"model path is not a directory: {model_path}")
        report["footprint"] = model_footprint(model_path)
        report["fit"] = fit_verdict(report["gpu"], report["footprint"])

        if not args.skip_generation:
            budgets = tuple(int(b) for b in args.budgets.split(",") if b.strip())
            print(f"probing generation ({report['footprint'].get('weights_gib')} GiB weights, "
                  f"{'continuous batching' if args.cache_size_gib else 'stateful default'}):",
                  flush=True)
            report["generation"] = generation_probe(
                model_path, args.device,
                cache_size_gib=args.cache_size_gib, budgets=budgets,
            )

    print(json.dumps(report, indent=2, default=str))
    if args.output:
        out = Path(args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2, default=str), encoding="utf-8")
        print(f"wrote {out}")

    gen = report.get("generation")
    if gen and not gen.get("generates_multi_token"):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
