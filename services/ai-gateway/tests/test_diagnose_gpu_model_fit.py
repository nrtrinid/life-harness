"""Tests for the GPU/model-fit diagnostic utility (no GPU, no model, no network)."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "diagnose_gpu_model_fit.py"
SPEC = importlib.util.spec_from_file_location("diagnose_gpu_model_fit", SCRIPT_PATH)
diag = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
sys.modules[SPEC.name] = diag
SPEC.loader.exec_module(diag)


def write_model(tmp_path: Path, *, weights_bytes: int = 1024, **cfg_overrides) -> Path:
    d = tmp_path / "model"
    d.mkdir(parents=True)
    (d / "openvino_model.bin").write_bytes(b"\0" * weights_bytes)
    cfg = {
        "model_type": "qwen3",
        "num_hidden_layers": 40,
        "hidden_size": 5120,
        "num_attention_heads": 40,
        "num_key_value_heads": 8,
        "head_dim": 128,
        "max_position_embeddings": 40960,
        "vocab_size": 151936,
    }
    cfg.update(cfg_overrides)
    (d / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
    return d


# --------------------------------------------------------------------------- #
# KV footprint arithmetic
# --------------------------------------------------------------------------- #


def test_kv_footprint_matches_hand_calculation(tmp_path):
    d = write_model(tmp_path)
    fp = diag.model_footprint(d)
    # 2 (K+V) * 40 layers * 8 kv_heads * 128 head_dim * 2 bytes = 163_840
    assert fp["kv_bytes_per_token_fp16"] == 163_840
    assert fp["kv_kib_per_token_fp16"] == 160.0
    # 163_840 * 40_960 / 2**30
    assert fp["kv_gib_at_full_context"] == pytest.approx(6.25, abs=0.01)


def test_head_dim_derived_when_absent(tmp_path):
    d = write_model(tmp_path, head_dim=None, hidden_size=4096, num_attention_heads=32)
    fp = diag.model_footprint(d)
    assert fp["head_dim"] == 128


def test_fewer_layers_means_smaller_kv(tmp_path):
    big = diag.model_footprint(write_model(tmp_path / "a", num_hidden_layers=48))
    small = diag.model_footprint(write_model(tmp_path / "b", num_hidden_layers=40))
    assert big["kv_bytes_per_token_fp16"] > small["kv_bytes_per_token_fp16"]


def test_weights_plus_kv_totals(tmp_path):
    d = write_model(tmp_path, weights_bytes=2 * 1024 ** 3)
    fp = diag.model_footprint(d)
    assert fp["weights_gib"] == pytest.approx(2.0, abs=0.01)
    assert fp["weights_plus_full_kv_gib"] == pytest.approx(
        fp["weights_gib"] + fp["kv_gib_at_full_context"], abs=0.01
    )


def test_missing_config_is_reported_not_crashed(tmp_path):
    d = tmp_path / "bare"
    d.mkdir()
    (d / "openvino_model.bin").write_bytes(b"\0" * 16)
    fp = diag.model_footprint(d)
    assert "<warning>" in fp
    assert "weights_gib" in fp


# --------------------------------------------------------------------------- #
# Fit verdict
# --------------------------------------------------------------------------- #


def test_fit_verdict_flags_thin_headroom():
    facts = {"GPU_DEVICE_TOTAL_MEM_SIZE_GIB": 15.559}
    footprint = {"weights_plus_full_kv_gib": 15.29}
    verdict = diag.fit_verdict(facts, footprint)
    assert verdict["computable"] is True
    assert verdict["headroom_gib"] == pytest.approx(0.269, abs=0.01)


def test_fit_verdict_reports_ample_headroom():
    facts = {"GPU_DEVICE_TOTAL_MEM_SIZE_GIB": 15.559}
    footprint = {"weights_plus_full_kv_gib": 10.14}
    assert diag.fit_verdict(facts, footprint)["headroom_gib"] == pytest.approx(5.419, abs=0.01)


def test_fit_verdict_degrades_when_inputs_missing():
    assert diag.fit_verdict({}, {})["computable"] is False
    assert diag.fit_verdict({"GPU_DEVICE_TOTAL_MEM_SIZE_GIB": 15.5}, {})["computable"] is False


# --------------------------------------------------------------------------- #
# Token-budget semantics: one token is NOT success
# --------------------------------------------------------------------------- #


def test_default_budgets_probe_beyond_a_single_token():
    assert diag.DEFAULT_TOKEN_BUDGETS[0] == 1
    assert max(diag.DEFAULT_TOKEN_BUDGETS) >= 32, (
        "must probe well past one token; a pipeline can die on the second"
    )


def test_gpu_process_mb_is_non_fatal_off_windows(monkeypatch):
    monkeypatch.setattr(diag.sys, "platform", "linux")
    assert diag.gpu_process_mb(1234) is None


# --------------------------------------------------------------------------- #
# CLI surface
# --------------------------------------------------------------------------- #


def test_cli_defaults_to_stateful_and_no_model():
    args = diag.build_parser().parse_args([])
    assert args.device == "GPU"
    assert args.model_path is None
    assert args.cache_size_gib is None      # stateful default, matching production
    assert args.skip_generation is False


def test_cli_accepts_cache_budget_and_custom_budgets():
    args = diag.build_parser().parse_args(
        ["--model-path", "m", "--cache-size-gib", "2", "--budgets", "1,8", "--skip-generation"]
    )
    assert args.cache_size_gib == 2
    assert args.budgets == "1,8"
    assert args.skip_generation is True


def test_static_only_run_never_loads_a_model(tmp_path, monkeypatch, capsys):
    """--skip-generation must not touch the generation path at all."""
    d = write_model(tmp_path)

    def explode(*a, **k):
        raise AssertionError("generation_probe must not run with --skip-generation")

    monkeypatch.setattr(diag, "generation_probe", explode)
    monkeypatch.setattr(diag, "gpu_facts", lambda device: {"device": device})
    monkeypatch.setattr(diag, "scheduler_defaults", lambda: {})

    rc = diag.main(["--model-path", str(d), "--skip-generation"])
    assert rc == 0
    assert "kv_gib_at_full_context" in capsys.readouterr().out


def test_main_returns_nonzero_when_model_only_emits_one_token(tmp_path, monkeypatch):
    d = write_model(tmp_path)
    monkeypatch.setattr(diag, "gpu_facts", lambda device: {"device": device})
    monkeypatch.setattr(diag, "scheduler_defaults", lambda: {})
    monkeypatch.setattr(diag, "generation_probe", lambda *a, **k: {
        "generates_multi_token": False, "generates_only_one_token": True, "passed": 1,
    })
    assert diag.main(["--model-path", str(d)]) == 1


def test_main_returns_zero_on_full_multi_token_success(tmp_path, monkeypatch):
    d = write_model(tmp_path)
    monkeypatch.setattr(diag, "gpu_facts", lambda device: {"device": device})
    monkeypatch.setattr(diag, "scheduler_defaults", lambda: {})
    monkeypatch.setattr(diag, "generation_probe", lambda *a, **k: {
        "generates_multi_token": True, "generates_only_one_token": False, "passed": 4,
    })
    assert diag.main(["--model-path", str(d)]) == 0


def test_script_does_not_import_product_package():
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    assert "from app" not in source
    assert "import app" not in source
