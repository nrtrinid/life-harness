#!/usr/bin/env python3
"""Reusable local coding-model bakeoff harness (non-product, manual/bench only).

Targets a **loopback** ai-gateway and exercises the dedicated coding lane
(`/ai/coding/chat` and `/ai/coding/chat/stream`) with a synthetic prompt suite,
recording latency, output size, terminal-event correctness, failure category and
objective automated checks as structured JSON evidence.

This harness adds no production endpoint and imports nothing from ``app`` so it
stays outside the service package. It never reads credentials, never contacts a
cloud endpoint, and refuses a non-loopback base URL.

Objective checks are deliberately shallow: they measure *format and constraint
compliance*, not correctness. Qualitative scoring stays a separate human step.

Example
-------
    python scripts/local_model_bakeoff.py \
        --base-url http://127.0.0.1:8111 \
        --model-label qwen3-8b-int4-ov \
        --warmup 1 --repetitions 2 --mode both \
        --output ../../tmp/bakeoff/qwen3-8b.json
"""

from __future__ import annotations

import argparse
import ast
import json
import platform
import re
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator
from urllib.parse import urlparse

import httpx

SERVICE_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PROMPT_SUITE = SERVICE_ROOT / "evals" / "coding" / "bakeoff_prompts_v1.json"
DEFAULT_BASE_URL = "http://127.0.0.1:8111"
DEFAULT_MODEL_ALIAS = "coding_fast"

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})

# Sentinels emitted by the deterministic fake/mock coding backend. Their presence
# in a "real model" run means the gateway was not actually running the model.
MOCK_SENTINELS = (
    "CODING_MOCK_OK",
    "CONTINUATION_OK:",
    "CONTINUATION_ERROR:",
    "fake-coding:",
    "__CODING_",
)

FENCE_RE = re.compile(r"```([A-Za-z0-9_+-]*)\s*\n(.*?)```", re.DOTALL)
NUMBERED_RE = re.compile(r"^\s*(\d+)[.)]\s+\S", re.MULTILINE)


# --------------------------------------------------------------------------- #
# Failure taxonomy
# --------------------------------------------------------------------------- #


class FailureCategory:
    NONE = "none"
    CONNECTION = "connection_error"
    TIMEOUT = "timeout"
    HTTP_ERROR = "http_error"
    INVALID_BODY = "invalid_body"
    EMPTY_OUTPUT = "empty_output"
    STREAM_NO_TERMINAL = "stream_no_terminal_event"
    STREAM_MULTIPLE_TERMINAL = "stream_multiple_terminal_events"
    STREAM_ERROR_EVENT = "stream_error_event"
    MOCK_SENTINEL = "mock_sentinel_in_real_run"


# --------------------------------------------------------------------------- #
# Objective automated checks
# --------------------------------------------------------------------------- #


def _fenced_blocks(text: str) -> list[tuple[str, str]]:
    return [(lang.lower(), body) for lang, body in FENCE_RE.findall(text)]


def _blocks_for_language(text: str, language: str) -> list[str]:
    language = language.lower()
    aliases = {"python": {"python", "py"}, "typescript": {"typescript", "ts"},
               "javascript": {"javascript", "js"}}
    accepted = aliases.get(language, {language})
    return [body for lang, body in _fenced_blocks(text) if lang in accepted]


def _as_list(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    return [value]


def run_check(check: dict[str, Any], output: str) -> dict[str, Any]:
    """Evaluate one objective check against model output.

    Returns ``{"type", "label", "passed", "detail"}``. Unknown check types are
    reported as ``passed=None`` rather than silently treated as success.
    """
    ctype = str(check.get("type") or "")
    label = str(check.get("label") or ctype)
    value = check.get("value")
    detail = ""
    passed: bool | None

    if ctype == "required_substring":
        needles = [str(v) for v in _as_list(value)]
        missing = [n for n in needles if n not in output]
        passed = not missing
        detail = "" if passed else f"missing: {missing}"

    elif ctype == "forbidden_substring":
        needles = [str(v) for v in _as_list(value)]
        present = [n for n in needles if n in output]
        passed = not present
        detail = "" if passed else f"present: {present}"

    elif ctype == "required_regex":
        passed = re.search(str(value), output) is not None
        detail = "" if passed else "pattern not found"

    elif ctype == "forbidden_regex":
        match = re.search(str(value), output)
        passed = match is None
        detail = "" if passed else f"matched: {match.group(0)[:60]!r}"

    elif ctype == "language_marker":
        blocks = _blocks_for_language(output, str(value))
        passed = bool(blocks)
        detail = "" if passed else f"no fenced {value} block"

    elif ctype == "python_parses":
        blocks = _blocks_for_language(output, "python")
        if not blocks:
            passed = False
            detail = "no python block to parse"
        else:
            try:
                ast.parse(blocks[0])
                passed = True
            except SyntaxError as exc:
                passed = False
                detail = f"SyntaxError: {exc.msg} (line {exc.lineno})"

    elif ctype == "snake_case_defs":
        blocks = _blocks_for_language(output, "python")
        if not blocks:
            passed = False
            detail = "no python block"
        else:
            try:
                tree = ast.parse(blocks[0])
            except SyntaxError as exc:
                passed = False
                detail = f"unparseable: {exc.msg}"
            else:
                names = [
                    node.name
                    for node in ast.walk(tree)
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                ]
                bad = [n for n in names if not re.fullmatch(r"[a-z_][a-z0-9_]*", n)]
                passed = not bad
                detail = "" if passed else f"non snake_case: {bad}"

    elif ctype == "numbered_item_count":
        found = len(NUMBERED_RE.findall(output))
        passed = found == int(value)
        detail = "" if passed else f"found {found}, expected {value}"

    elif ctype == "required_fields":
        try:
            parsed = json.loads(output.strip())
        except (ValueError, TypeError):
            passed = False
            detail = "output is not a JSON object"
        else:
            if not isinstance(parsed, dict):
                passed = False
                detail = "output JSON is not an object"
            else:
                missing = [f for f in _as_list(value) if f not in parsed]
                passed = not missing
                detail = "" if passed else f"missing fields: {missing}"

    elif ctype == "max_output_chars":
        passed = len(output.strip()) <= int(value)
        detail = "" if passed else f"{len(output.strip())} chars > {value}"

    else:
        passed = None
        detail = f"unknown check type {ctype!r}"

    return {"type": ctype, "label": label, "passed": passed, "detail": detail}


def detect_mock_sentinel(output: str) -> str | None:
    for sentinel in MOCK_SENTINELS:
        if sentinel in output:
            return sentinel
    return None


# --------------------------------------------------------------------------- #
# Resource sampling (best effort, Windows/Intel aware, never fatal)
# --------------------------------------------------------------------------- #


def _powershell(script: str, timeout: float = 25.0) -> str | None:
    if platform.system() != "Windows":
        return None
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.strip() or None


def find_gateway_pid(port: int) -> int | None:
    out = _powershell(
        "(Get-NetTCPConnection -LocalPort %d -State Listen -ErrorAction SilentlyContinue "
        "| Select-Object -First 1).OwningProcess" % port
    )
    if not out:
        return None
    try:
        return int(out.splitlines()[0].strip())
    except ValueError:
        return None


def sample_resources(pid: int | None) -> dict[str, Any]:
    """Best-effort process + Intel GPU memory sample. Missing tools -> nulls."""
    sample: dict[str, Any] = {
        "pid": pid,
        "process_working_set_mb": None,
        "process_private_mb": None,
        "gpu_dedicated_mb": None,
        "gpu_shared_mb": None,
        "source": None,
    }
    if pid is None:
        return sample

    proc_out = _powershell(
        "$p = Get-Process -Id %d -ErrorAction SilentlyContinue; "
        "if ($p) { \"{0}|{1}\" -f $p.WorkingSet64, $p.PrivateMemorySize64 }" % pid
    )
    if proc_out and "|" in proc_out:
        try:
            ws, priv = proc_out.split("|", 1)
            sample["process_working_set_mb"] = round(int(ws) / (1024 * 1024), 1)
            sample["process_private_mb"] = round(int(priv) / (1024 * 1024), 1)
        except ValueError:
            pass

    # Windows exposes per-process GPU memory via performance counters. On an
    # Intel Arc this reports the discrete adapter's dedicated allocation.
    gpu_out = _powershell(
        "try { "
        "$d = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' -EA Stop).CounterSamples "
        "| Where-Object { $_.InstanceName -like 'pid_%d_*' } "
        "| Measure-Object -Property CookedValue -Sum; "
        "$s = (Get-Counter '\\GPU Process Memory(*)\\Shared Usage' -EA SilentlyContinue).CounterSamples "
        "| Where-Object { $_.InstanceName -like 'pid_%d_*' } "
        "| Measure-Object -Property CookedValue -Sum; "
        "\"{0}|{1}\" -f $d.Sum, $s.Sum } catch { '' }" % (pid, pid),
        timeout=40.0,
    )
    if gpu_out and "|" in gpu_out:
        ded, shared = gpu_out.split("|", 1)
        for key, raw in (("gpu_dedicated_mb", ded), ("gpu_shared_mb", shared)):
            try:
                sample[key] = round(float(raw) / (1024 * 1024), 1)
            except ValueError:
                sample[key] = None
        sample["source"] = "windows_gpu_process_memory_counter"
    return sample


# --------------------------------------------------------------------------- #
# Request execution
# --------------------------------------------------------------------------- #


@dataclass
class Attempt:
    prompt_id: str
    mode: str
    iteration: int
    measured: bool
    status: int | None = None
    failure_category: str = FailureCategory.NONE
    failure_detail: str = ""
    first_response_s: float | None = None
    total_s: float | None = None
    output_chars: int = 0
    delta_count: int | None = None
    terminal_events: list[str] = field(default_factory=list)
    exactly_one_terminal: bool | None = None
    stop_reason: str | None = None
    checks: list[dict[str, Any]] = field(default_factory=list)
    checks_passed: int = 0
    checks_total: int = 0
    output_preview: str = ""
    # Populated only with --record-full-output, for offline qualitative scoring.
    # Callers must keep the resulting file inside an ignored artifact directory.
    output_full: str | None = None


def assert_loopback(base_url: str) -> None:
    host = (urlparse(base_url).hostname or "").lower()
    if host not in LOOPBACK_HOSTS:
        raise SystemExit(
            f"refusing non-loopback base URL {base_url!r}: this harness is "
            "local-only by design"
        )


def build_payload(prompt: dict[str, Any], defaults: dict[str, Any], *,
                  model_alias: str, stream: bool,
                  max_tokens_override: int | None) -> dict[str, Any]:
    max_tokens = (
        max_tokens_override
        if max_tokens_override is not None
        else prompt.get("max_tokens", defaults.get("max_tokens", 512))
    )
    payload: dict[str, Any] = {
        "model_alias": model_alias,
        "messages": prompt["messages"],
        "max_tokens": int(max_tokens),
        "temperature": float(prompt.get("temperature", defaults.get("temperature", 0.2))),
        "stream": stream,
    }
    system = prompt.get("system", defaults.get("system"))
    if system:
        payload["system"] = system
    return payload


def _iter_sse_payloads(lines: Iterable[str]) -> Iterator[str]:
    """Gateway coding SSE is ``data: {json}`` only (app/coding_stream.py::_sse)."""
    for raw in lines:
        if raw.startswith("data:"):
            yield raw.split(":", 1)[1].strip()


def _score_output(prompt: dict[str, Any], output: str, attempt: Attempt,
                  *, record_full: bool = False) -> None:
    checks = [run_check(c, output) for c in prompt.get("checks", [])]
    attempt.checks = checks
    attempt.checks_total = len(checks)
    attempt.checks_passed = sum(1 for c in checks if c["passed"] is True)
    attempt.output_chars = len(output)
    attempt.output_preview = output[:160].replace("\n", " ")
    if record_full:
        attempt.output_full = output
    sentinel = detect_mock_sentinel(output)
    if sentinel:
        attempt.failure_category = FailureCategory.MOCK_SENTINEL
        attempt.failure_detail = f"sentinel {sentinel!r} present"
    elif not output.strip():
        attempt.failure_category = FailureCategory.EMPTY_OUTPUT


def run_non_streaming(client: httpx.Client, prompt: dict[str, Any],
                      payload: dict[str, Any], attempt: Attempt,
                      *, record_full: bool = False) -> Attempt:
    t0 = time.perf_counter()
    try:
        response = client.post("/ai/coding/chat", json=payload)
    except httpx.TimeoutException as exc:
        attempt.failure_category = FailureCategory.TIMEOUT
        attempt.failure_detail = type(exc).__name__
        attempt.total_s = round(time.perf_counter() - t0, 3)
        return attempt
    except httpx.HTTPError as exc:
        attempt.failure_category = FailureCategory.CONNECTION
        attempt.failure_detail = type(exc).__name__
        attempt.total_s = round(time.perf_counter() - t0, 3)
        return attempt

    elapsed = round(time.perf_counter() - t0, 3)
    attempt.total_s = elapsed
    attempt.first_response_s = elapsed  # non-streaming: first byte == whole body
    attempt.status = response.status_code

    if response.status_code != 200:
        attempt.failure_category = FailureCategory.HTTP_ERROR
        attempt.failure_detail = f"HTTP {response.status_code}"
        return attempt

    try:
        body = response.json()
        blocks = body["content"]
    except (ValueError, KeyError, TypeError) as exc:
        attempt.failure_category = FailureCategory.INVALID_BODY
        attempt.failure_detail = type(exc).__name__
        return attempt

    attempt.stop_reason = body.get("stop_reason")
    text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
    _score_output(prompt, text, attempt, record_full=record_full)
    return attempt


def run_streaming(client: httpx.Client, prompt: dict[str, Any],
                  payload: dict[str, Any], attempt: Attempt,
                  *, record_full: bool = False) -> Attempt:
    t0 = time.perf_counter()
    parts: list[str] = []
    terminal: list[str] = []
    deltas = 0
    first_delta: float | None = None
    error_message: str | None = None

    try:
        with client.stream("POST", "/ai/coding/chat/stream", json=payload) as response:
            attempt.status = response.status_code
            if response.status_code != 200:
                response.read()
                attempt.failure_category = FailureCategory.HTTP_ERROR
                attempt.failure_detail = f"HTTP {response.status_code}"
                attempt.total_s = round(time.perf_counter() - t0, 3)
                return attempt
            for raw in _iter_sse_payloads(response.iter_lines()):
                try:
                    event = json.loads(raw)
                except (ValueError, TypeError):
                    continue
                etype = event.get("type")
                if etype == "delta":
                    deltas += 1
                    if first_delta is None:
                        first_delta = time.perf_counter() - t0
                    parts.append(str(event.get("text") or ""))
                elif etype in ("done", "error"):
                    terminal.append(etype)
                    if etype == "error":
                        error_message = str(event.get("message") or "")
    except httpx.TimeoutException as exc:
        attempt.failure_category = FailureCategory.TIMEOUT
        attempt.failure_detail = type(exc).__name__
        attempt.total_s = round(time.perf_counter() - t0, 3)
        return attempt
    except httpx.HTTPError as exc:
        attempt.failure_category = FailureCategory.CONNECTION
        attempt.failure_detail = type(exc).__name__
        attempt.total_s = round(time.perf_counter() - t0, 3)
        return attempt

    attempt.total_s = round(time.perf_counter() - t0, 3)
    attempt.first_response_s = round(first_delta, 3) if first_delta is not None else None
    attempt.delta_count = deltas
    attempt.terminal_events = terminal
    attempt.exactly_one_terminal = len(terminal) == 1

    text = "".join(parts)
    _score_output(prompt, text, attempt, record_full=record_full)

    # Terminal-event correctness is judged after content scoring so that a
    # malformed stream is never reported as a clean success.
    if not terminal:
        attempt.failure_category = FailureCategory.STREAM_NO_TERMINAL
        attempt.failure_detail = "stream ended without done/error"
    elif len(terminal) > 1:
        attempt.failure_category = FailureCategory.STREAM_MULTIPLE_TERMINAL
        attempt.failure_detail = f"terminal events: {terminal}"
    elif terminal == ["error"]:
        attempt.failure_category = FailureCategory.STREAM_ERROR_EVENT
        attempt.failure_detail = (error_message or "")[:200]
    return attempt


def execute_attempt(client: httpx.Client, prompt: dict[str, Any],
                    defaults: dict[str, Any], *, mode: str, iteration: int,
                    measured: bool, model_alias: str,
                    max_tokens_override: int | None,
                    record_full: bool = False) -> Attempt:
    attempt = Attempt(
        prompt_id=str(prompt["id"]), mode=mode, iteration=iteration, measured=measured
    )
    payload = build_payload(
        prompt, defaults, model_alias=model_alias,
        stream=(mode == "streaming"), max_tokens_override=max_tokens_override,
    )
    if mode == "streaming":
        return run_streaming(client, prompt, payload, attempt, record_full=record_full)
    return run_non_streaming(client, prompt, payload, attempt, record_full=record_full)


# --------------------------------------------------------------------------- #
# Suite / reporting
# --------------------------------------------------------------------------- #


def load_prompt_suite(path: Path) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("prompts"), list):
        raise SystemExit(f"invalid prompt suite: {path}")
    if not data["prompts"]:
        raise SystemExit(f"prompt suite has no prompts: {path}")
    seen: set[str] = set()
    for prompt in data["prompts"]:
        pid = prompt.get("id")
        if not pid or pid in seen:
            raise SystemExit(f"prompt suite has missing/duplicate id: {pid!r}")
        seen.add(str(pid))
        if not isinstance(prompt.get("messages"), list) or not prompt["messages"]:
            raise SystemExit(f"prompt {pid!r} has no messages")
    return data


def fetch_model_identity(client: httpx.Client) -> dict[str, Any]:
    try:
        response = client.get("/health")
        body = response.json()
    except (httpx.HTTPError, ValueError):
        return {"reachable": False}
    return {
        "reachable": True,
        "status": response.status_code,
        "provider": body.get("provider"),
        "provider_ready": body.get("provider_ready"),
        "model": body.get("model"),
        "device": body.get("device"),
        "slots": {
            k: v.get("state") for k, v in (body.get("slots") or {}).items()
        },
    }


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 3)


def summarize(attempts: list[Attempt]) -> dict[str, Any]:
    measured = [a for a in attempts if a.measured]
    summary: dict[str, Any] = {}
    for mode in ("non_streaming", "streaming"):
        rows = [a for a in measured if a.mode == mode]
        if not rows:
            continue
        ok = [a for a in rows if a.failure_category == FailureCategory.NONE]
        totals = [a.total_s for a in ok if a.total_s is not None]
        firsts = [a.first_response_s for a in ok if a.first_response_s is not None]
        checks_total = sum(a.checks_total for a in rows)
        checks_passed = sum(a.checks_passed for a in rows)
        failures: dict[str, int] = {}
        for a in rows:
            if a.failure_category != FailureCategory.NONE:
                failures[a.failure_category] = failures.get(a.failure_category, 0) + 1
        summary[mode] = {
            "attempts": len(rows),
            "successful": len(ok),
            "success_rate": round(len(ok) / len(rows), 4) if rows else None,
            "failures_by_category": failures,
            "total_s_mean": round(sum(totals) / len(totals), 3) if totals else None,
            "total_s_p50": _percentile(totals, 50),
            "total_s_p95": _percentile(totals, 95),
            "first_response_s_mean": (
                round(sum(firsts) / len(firsts), 3) if firsts else None
            ),
            "output_chars_mean": (
                round(sum(a.output_chars for a in ok) / len(ok), 1) if ok else None
            ),
            "checks_total": checks_total,
            "checks_passed": checks_passed,
            "check_pass_rate": (
                round(checks_passed / checks_total, 4) if checks_total else None
            ),
        }
        if mode == "streaming":
            terminal_ok = [a for a in rows if a.exactly_one_terminal is True]
            summary[mode]["exactly_one_terminal_rate"] = (
                round(len(terminal_ok) / len(rows), 4) if rows else None
            )
            deltas = [a.delta_count for a in ok if a.delta_count is not None]
            summary[mode]["delta_count_mean"] = (
                round(sum(deltas) / len(deltas), 1) if deltas else None
            )
    return summary


def per_prompt_table(attempts: list[Attempt]) -> list[dict[str, Any]]:
    rows: dict[tuple[str, str], dict[str, Any]] = {}
    for a in attempts:
        if not a.measured:
            continue
        key = (a.prompt_id, a.mode)
        row = rows.setdefault(key, {
            "prompt_id": a.prompt_id, "mode": a.mode, "runs": 0,
            "successes": 0, "checks_passed": 0, "checks_total": 0,
            "total_s": [], "failures": [],
        })
        row["runs"] += 1
        row["checks_passed"] += a.checks_passed
        row["checks_total"] += a.checks_total
        if a.failure_category == FailureCategory.NONE:
            row["successes"] += 1
            if a.total_s is not None:
                row["total_s"].append(a.total_s)
        else:
            row["failures"].append(a.failure_category)
    out = []
    for row in rows.values():
        totals = row.pop("total_s")
        row["total_s_mean"] = round(sum(totals) / len(totals), 3) if totals else None
        row["check_pass_rate"] = (
            round(row["checks_passed"] / row["checks_total"], 4)
            if row["checks_total"] else None
        )
        out.append(row)
    return sorted(out, key=lambda r: (r["prompt_id"], r["mode"]))


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Local coding-model bakeoff harness (loopback only)"
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--model-label", required=True,
                        help="Human label recorded in the evidence file")
    parser.add_argument("--model-alias", default=DEFAULT_MODEL_ALIAS)
    parser.add_argument("--prompt-suite", default=str(DEFAULT_PROMPT_SUITE))
    parser.add_argument("--warmup", type=int, default=1,
                        help="Unmeasured warmup iterations per prompt")
    parser.add_argument("--repetitions", type=int, default=1,
                        help="Measured iterations per prompt")
    parser.add_argument("--mode", choices=["non_streaming", "streaming", "both"],
                        default="both")
    parser.add_argument("--max-tokens", type=int, default=None,
                        help="Override every prompt's max_tokens")
    parser.add_argument("--timeout", type=float, default=600.0)
    parser.add_argument("--only", default=None,
                        help="Comma-separated prompt ids to run")
    parser.add_argument("--output", default=None,
                        help="Path to write structured JSON evidence")
    parser.add_argument("--sample-resources", action="store_true",
                        help="Sample process/GPU memory (Windows counters)")
    parser.add_argument("--record-full-output", action="store_true",
                        help="Record complete model output for offline qualitative "
                             "scoring. Write only into an ignored artifact directory.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    assert_loopback(args.base_url)

    if args.warmup < 0 or args.repetitions < 1:
        raise SystemExit("--warmup must be >= 0 and --repetitions >= 1")

    suite = load_prompt_suite(Path(args.prompt_suite))
    defaults = suite.get("defaults") or {}
    prompts = suite["prompts"]
    if args.only:
        wanted = {p.strip() for p in args.only.split(",") if p.strip()}
        prompts = [p for p in prompts if p["id"] in wanted]
        if not prompts:
            raise SystemExit(f"--only matched no prompts: {sorted(wanted)}")

    modes = ["non_streaming", "streaming"] if args.mode == "both" else [args.mode]
    port = urlparse(args.base_url).port or 80
    pid = find_gateway_pid(port) if args.sample_resources else None

    attempts: list[Attempt] = []
    resource_samples: list[dict[str, Any]] = []

    with httpx.Client(base_url=args.base_url, timeout=args.timeout) as client:
        identity = fetch_model_identity(client)
        if not identity.get("reachable"):
            raise SystemExit(f"gateway not reachable at {args.base_url}")

        if args.sample_resources:
            resource_samples.append({"phase": "before", **sample_resources(pid)})

        for mode in modes:
            for prompt in prompts:
                for i in range(args.warmup):
                    attempts.append(execute_attempt(
                        client, prompt, defaults, mode=mode, iteration=i,
                        measured=False, model_alias=args.model_alias,
                        max_tokens_override=args.max_tokens,
                        record_full=args.record_full_output,
                    ))
                for i in range(args.repetitions):
                    attempt = execute_attempt(
                        client, prompt, defaults, mode=mode, iteration=i,
                        measured=True, model_alias=args.model_alias,
                        max_tokens_override=args.max_tokens,
                        record_full=args.record_full_output,
                    )
                    attempts.append(attempt)
                    print(
                        f"[{args.model_label}] {mode:<14} {attempt.prompt_id:<32} "
                        f"rep={i} status={attempt.status} "
                        f"total={attempt.total_s}s chars={attempt.output_chars} "
                        f"checks={attempt.checks_passed}/{attempt.checks_total} "
                        f"fail={attempt.failure_category}",
                        flush=True,
                    )
            if args.sample_resources:
                resource_samples.append({"phase": f"after_{mode}", **sample_resources(pid)})

        final_health = fetch_model_identity(client)

    peak_gpu = [
        s["gpu_dedicated_mb"] for s in resource_samples
        if s.get("gpu_dedicated_mb") is not None
    ]
    report = {
        "harness_version": "1",
        "timestamp": datetime.now(timezone.utc).replace(microsecond=0)
        .isoformat().replace("+00:00", "Z"),
        "model_label": args.model_label,
        "model_identity": identity,
        "health_after_run": final_health,
        "config": {
            "base_url": args.base_url,
            "model_alias": args.model_alias,
            "prompt_suite": str(args.prompt_suite),
            "suite_version": suite.get("suite_version"),
            "prompt_count": len(prompts),
            "warmup": args.warmup,
            "repetitions": args.repetitions,
            "modes": modes,
            "max_tokens_override": args.max_tokens,
            "timeout_s": args.timeout,
            "record_full_output": args.record_full_output,
        },
        "resource_samples": resource_samples,
        "peak_gpu_dedicated_mb": max(peak_gpu) if peak_gpu else None,
        "summary": summarize(attempts),
        "per_prompt": per_prompt_table(attempts),
        "attempts": [asdict(a) for a in attempts],
    }

    print(json.dumps(report["summary"], indent=2))

    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False),
                            encoding="utf-8")
        print(f"wrote {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
