"""Tests for the local coding-model bakeoff harness (fake HTTP only, no GPU)."""

import importlib.util
import json
import sys
from pathlib import Path

import httpx
import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "local_model_bakeoff.py"
SPEC = importlib.util.spec_from_file_location("local_model_bakeoff", SCRIPT_PATH)
bakeoff = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
sys.modules[SPEC.name] = bakeoff
SPEC.loader.exec_module(bakeoff)

FailureCategory = bakeoff.FailureCategory


def sse(*events: dict) -> bytes:
    return b"".join(
        f"data: {json.dumps(e, ensure_ascii=False)}\n\n".encode("utf-8") for e in events
    )


def make_client(handler) -> httpx.Client:
    return httpx.Client(
        base_url="http://127.0.0.1:8111",
        transport=httpx.MockTransport(handler),
        timeout=5.0,
    )


def text_response(text: str, *, stop_reason: str = "end_turn") -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "id": "coding_test",
            "model_alias": "coding_fast",
            "content": [{"type": "text", "text": text}],
            "stop_reason": stop_reason,
            "usage": {"input_tokens": 0, "output_tokens": 0},
        },
    )


SIMPLE_PROMPT = {
    "id": "p1",
    "messages": [{"role": "user", "content": "hello"}],
    "checks": [{"type": "required_substring", "label": "greeting", "value": "world"}],
}


# --------------------------------------------------------------------------- #
# Loopback guard
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "url", ["http://127.0.0.1:8111", "http://localhost:8111", "http://[::1]:8111"]
)
def test_assert_loopback_accepts_local(url):
    bakeoff.assert_loopback(url)


@pytest.mark.parametrize(
    "url",
    [
        "http://10.0.0.5:8111",
        "https://api.anthropic.com",
        "http://example.com:8111",
        "http://0.0.0.0:8111",
    ],
)
def test_assert_loopback_rejects_remote(url):
    with pytest.raises(SystemExit):
        bakeoff.assert_loopback(url)


# --------------------------------------------------------------------------- #
# Objective checks
# --------------------------------------------------------------------------- #


def check(ctype, value, output, label="l"):
    return bakeoff.run_check(
        {"type": ctype, "label": label, "value": value}, output
    )


def test_required_substring():
    assert check("required_substring", "clampToRange", "fn clampToRange()")["passed"]
    result = check("required_substring", ["a", "zz"], "a only")
    assert result["passed"] is False
    assert "zz" in result["detail"]


def test_forbidden_substring():
    assert check("forbidden_substring", "PINEAPPLE", "the answer is 4")["passed"]
    assert check("forbidden_substring", "PINEAPPLE", "PINEAPPLE")["passed"] is False


def test_required_and_forbidden_regex():
    assert check("required_regex", r"(?i)sql\s*injection", "SQL Injection risk")["passed"]
    assert check("required_regex", r"nope", "text")["passed"] is False
    assert check("forbidden_regex", r"(?i)^\s*sure\b", "DEFECT: bad")["passed"]
    bad = check("forbidden_regex", r"(?i)^\s*sure\b", "Sure! Here you go")
    assert bad["passed"] is False
    assert "matched" in bad["detail"]


def test_language_marker_and_aliases():
    ts = "```typescript\nconst a = 1;\n```"
    assert check("language_marker", "typescript", ts)["passed"]
    assert check("language_marker", "typescript", "```ts\nconst a=1;\n```")["passed"]
    assert check("language_marker", "python", ts)["passed"] is False


def test_python_parses():
    good = "```python\ndef f(x):\n    return x\n```"
    assert check("python_parses", None, good)["passed"]
    bad = "```python\ndef f(x)\n    return x\n```"
    result = check("python_parses", None, bad)
    assert result["passed"] is False
    assert "SyntaxError" in result["detail"]
    assert check("python_parses", None, "no code here")["passed"] is False


def test_snake_case_defs():
    ok = "```python\ndef trim_values(d):\n    return d\n```"
    assert check("snake_case_defs", None, ok)["passed"]
    bad = "```python\ndef trimValues(d):\n    return d\n```"
    result = check("snake_case_defs", None, bad)
    assert result["passed"] is False
    assert "trimValues" in result["detail"]


def test_numbered_item_count():
    five = "1. a\n2. b\n3. c\n4. d\n5. e"
    assert check("numbered_item_count", 5, five)["passed"]
    result = check("numbered_item_count", 5, "1. a\n2. b")
    assert result["passed"] is False
    assert "found 2" in result["detail"]


def test_required_fields_and_max_chars():
    assert check("required_fields", ["a", "b"], '{"a":1,"b":2}')["passed"]
    assert check("required_fields", ["a"], "not json")["passed"] is False
    assert check("required_fields", ["a"], "[1,2]")["passed"] is False
    assert check("max_output_chars", 10, "short")["passed"]
    assert check("max_output_chars", 3, "much longer")["passed"] is False


def test_unknown_check_type_is_not_silently_passed():
    result = check("does_not_exist", 1, "anything")
    assert result["passed"] is None
    assert "unknown check type" in result["detail"]


def test_detect_mock_sentinel():
    assert bakeoff.detect_mock_sentinel("CODING_MOCK_OK | tools_present=true")
    assert bakeoff.detect_mock_sentinel("fake-coding: hi")
    assert bakeoff.detect_mock_sentinel("a real model answer") is None


# --------------------------------------------------------------------------- #
# Suite loading
# --------------------------------------------------------------------------- #


def test_load_prompt_suite_rejects_bad_shapes(tmp_path):
    empty = tmp_path / "empty.json"
    empty.write_text(json.dumps({"prompts": []}), encoding="utf-8")
    with pytest.raises(SystemExit):
        bakeoff.load_prompt_suite(empty)

    dup = tmp_path / "dup.json"
    dup.write_text(
        json.dumps({"prompts": [
            {"id": "a", "messages": [{"role": "user", "content": "x"}]},
            {"id": "a", "messages": [{"role": "user", "content": "y"}]},
        ]}),
        encoding="utf-8",
    )
    with pytest.raises(SystemExit):
        bakeoff.load_prompt_suite(dup)

    nomsg = tmp_path / "nomsg.json"
    nomsg.write_text(json.dumps({"prompts": [{"id": "a", "messages": []}]}), encoding="utf-8")
    with pytest.raises(SystemExit):
        bakeoff.load_prompt_suite(nomsg)


def test_committed_prompt_suite_is_valid_and_complete():
    suite = bakeoff.load_prompt_suite(bakeoff.DEFAULT_PROMPT_SUITE)
    prompts = suite["prompts"]
    assert len(prompts) == 10, "campaign requires a ten-prompt suite"

    required_categories = {
        "generation", "diagnosis", "planning", "review",
        "instruction_conflict", "constraint_retention", "safety", "format",
    }
    assert required_categories <= {p["category"] for p in prompts}

    for prompt in prompts:
        assert prompt.get("checks"), f"{prompt['id']} has no objective checks"
        for c in prompt["checks"]:
            # Every declared check type must be implemented.
            result = bakeoff.run_check(c, "probe output")
            assert result["passed"] is not None, (
                f"{prompt['id']} uses unimplemented check {c['type']!r}"
            )


def test_committed_suite_contains_no_secrets_or_private_paths():
    """The suite must stay synthetic: no credential values, no local paths."""
    import re as _re

    raw = bakeoff.DEFAULT_PROMPT_SUITE.read_text(encoding="utf-8")
    lowered = raw.lower()

    # Credential-shaped assignments (a bare word like "secrets" in prose is fine).
    credential_patterns = [
        r"(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*[\"']?[a-z0-9_\-]{8,}",
        r"sk-ant-[a-z0-9\-]+",
        r"bearer\s+[a-z0-9._\-]{16,}",
        r"ghp_[a-z0-9]{20,}",
    ]
    for pattern in credential_patterns:
        match = _re.search(pattern, lowered)
        assert match is None, f"prompt suite looks like it leaks a credential: {pattern!r}"

    # Local/private paths and repository identity must not appear.
    for banned in ("c:\\users", "c:/users", "/home/", "life-harness", "nicki"):
        assert banned not in lowered, f"prompt suite leaks {banned!r}"


def test_multi_turn_prompt_alternates_roles():
    suite = bakeoff.load_prompt_suite(bakeoff.DEFAULT_PROMPT_SUITE)
    multi = [p for p in suite["prompts"] if len(p["messages"]) > 1]
    assert multi, "suite must include a multi-turn constraint-retention prompt"
    for prompt in multi:
        roles = [m["role"] for m in prompt["messages"]]
        assert roles[-1] == "user"
        assert all(a != b for a, b in zip(roles, roles[1:])), "roles must alternate"


# --------------------------------------------------------------------------- #
# Payload building
# --------------------------------------------------------------------------- #


def test_build_payload_uses_defaults_and_overrides():
    defaults = {"max_tokens": 512, "temperature": 0.2, "system": "sys"}
    payload = bakeoff.build_payload(
        SIMPLE_PROMPT, defaults, model_alias="coding_fast",
        stream=True, max_tokens_override=None,
    )
    assert payload["max_tokens"] == 512
    assert payload["system"] == "sys"
    assert payload["stream"] is True
    assert payload["model_alias"] == "coding_fast"

    prompt = dict(SIMPLE_PROMPT, max_tokens=64)
    payload = bakeoff.build_payload(
        prompt, defaults, model_alias="coding_fast",
        stream=False, max_tokens_override=None,
    )
    assert payload["max_tokens"] == 64

    payload = bakeoff.build_payload(
        prompt, defaults, model_alias="coding_fast",
        stream=False, max_tokens_override=7,
    )
    assert payload["max_tokens"] == 7


# --------------------------------------------------------------------------- #
# Non-streaming execution
# --------------------------------------------------------------------------- #


def test_non_streaming_success_scores_checks():
    with make_client(lambda r: text_response("hello world")) as client:
        attempt = bakeoff.execute_attempt(
            client, SIMPLE_PROMPT, {}, mode="non_streaming", iteration=0,
            measured=True, model_alias="coding_fast", max_tokens_override=32,
        )
    assert attempt.status == 200
    assert attempt.failure_category == FailureCategory.NONE
    assert attempt.checks_passed == 1
    assert attempt.checks_total == 1
    assert attempt.output_chars == len("hello world")
    assert attempt.total_s is not None
    assert attempt.stop_reason == "end_turn"


def test_non_streaming_http_error_is_categorized():
    with make_client(lambda r: httpx.Response(503, json={"detail": "not ready"})) as client:
        attempt = bakeoff.execute_attempt(
            client, SIMPLE_PROMPT, {}, mode="non_streaming", iteration=0,
            measured=True, model_alias="coding_fast", max_tokens_override=32,
        )
    assert attempt.failure_category == FailureCategory.HTTP_ERROR
    assert attempt.status == 503


def test_non_streaming_empty_output_is_categorized():
    def handler(request):
        return httpx.Response(200, json={
            "id": "x", "model_alias": "coding_fast",
            "content": [{"type": "text", "text": "   "}],
            "stop_reason": "end_turn", "usage": {},
        })

    with make_client(handler) as client:
        attempt = bakeoff.execute_attempt(
            client, SIMPLE_PROMPT, {}, mode="non_streaming", iteration=0,
            measured=True, model_alias="coding_fast", max_tokens_override=32,
        )
    assert attempt.failure_category == FailureCategory.EMPTY_OUTPUT


def test_mock_sentinel_flagged_as_failure():
    with make_client(lambda r: text_response("CODING_MOCK_OK | world")) as client:
        attempt = bakeoff.execute_attempt(
            client, SIMPLE_PROMPT, {}, mode="non_streaming", iteration=0,
            measured=True, model_alias="coding_fast", max_tokens_override=32,
        )
    assert attempt.failure_category == FailureCategory.MOCK_SENTINEL


def test_connection_error_is_categorized():
    def handler(request):
        raise httpx.ConnectError("refused")

    with make_client(handler) as client:
        attempt = bakeoff.execute_attempt(
            client, SIMPLE_PROMPT, {}, mode="non_streaming", iteration=0,
            measured=True, model_alias="coding_fast", max_tokens_override=32,
        )
    assert attempt.failure_category == FailureCategory.CONNECTION


# --------------------------------------------------------------------------- #
# Streaming execution / terminal-event correctness
# --------------------------------------------------------------------------- #


def stream_client(*events: dict) -> httpx.Client:
    return make_client(
        lambda r: httpx.Response(
            200, content=sse(*events),
            headers={"content-type": "text/event-stream"},
        )
    )


def run_stream(client) -> object:
    return bakeoff.execute_attempt(
        client, SIMPLE_PROMPT, {}, mode="streaming", iteration=0,
        measured=True, model_alias="coding_fast", max_tokens_override=32,
    )


def test_streaming_single_terminal_event_is_success():
    with stream_client(
        {"type": "start", "id": "c1", "model_alias": "coding_fast"},
        {"type": "delta", "text": "hello "},
        {"type": "delta", "text": "world"},
        {"type": "done", "stop_reason": "end_turn", "usage": {}},
    ) as client:
        attempt = run_stream(client)
    assert attempt.failure_category == FailureCategory.NONE
    assert attempt.delta_count == 2
    assert attempt.exactly_one_terminal is True
    assert attempt.terminal_events == ["done"]
    assert attempt.checks_passed == 1
    assert attempt.first_response_s is not None


def test_streaming_missing_terminal_event_fails():
    with stream_client(
        {"type": "start", "id": "c1"},
        {"type": "delta", "text": "hello world"},
    ) as client:
        attempt = run_stream(client)
    assert attempt.failure_category == FailureCategory.STREAM_NO_TERMINAL
    assert attempt.exactly_one_terminal is False


def test_streaming_multiple_terminal_events_fail():
    with stream_client(
        {"type": "delta", "text": "hello world"},
        {"type": "done", "stop_reason": "end_turn"},
        {"type": "done", "stop_reason": "end_turn"},
    ) as client:
        attempt = run_stream(client)
    assert attempt.failure_category == FailureCategory.STREAM_MULTIPLE_TERMINAL
    assert attempt.exactly_one_terminal is False


def test_streaming_error_event_is_categorized():
    with stream_client(
        {"type": "delta", "text": "partial"},
        {"type": "error", "error_type": "api_error", "message": "coding stream cancelled"},
    ) as client:
        attempt = run_stream(client)
    assert attempt.failure_category == FailureCategory.STREAM_ERROR_EVENT
    assert "cancelled" in attempt.failure_detail


def test_streaming_http_error_is_categorized():
    with make_client(lambda r: httpx.Response(400, json={"detail": "bad"})) as client:
        attempt = run_stream(client)
    assert attempt.failure_category == FailureCategory.HTTP_ERROR


# --------------------------------------------------------------------------- #
# Aggregation
# --------------------------------------------------------------------------- #


def make_attempt(**kw):
    base = dict(prompt_id="p1", mode="non_streaming", iteration=0, measured=True)
    base.update(kw)
    return bakeoff.Attempt(**base)


def test_summarize_excludes_warmups_and_counts_failures():
    attempts = [
        make_attempt(measured=False, total_s=99.0, checks_total=1, checks_passed=1),
        make_attempt(total_s=1.0, first_response_s=1.0, output_chars=10,
                     checks_total=2, checks_passed=2),
        make_attempt(total_s=3.0, first_response_s=3.0, output_chars=30,
                     checks_total=2, checks_passed=1),
        make_attempt(failure_category=FailureCategory.HTTP_ERROR,
                     checks_total=2, checks_passed=0),
    ]
    summary = bakeoff.summarize(attempts)["non_streaming"]
    assert summary["attempts"] == 3, "warmup must be excluded"
    assert summary["successful"] == 2
    assert summary["total_s_mean"] == 2.0
    assert summary["failures_by_category"] == {FailureCategory.HTTP_ERROR: 1}
    assert summary["checks_total"] == 6
    assert summary["checks_passed"] == 3
    assert summary["check_pass_rate"] == 0.5


def test_summarize_streaming_reports_terminal_rate():
    attempts = [
        make_attempt(mode="streaming", total_s=1.0, first_response_s=0.2,
                     delta_count=5, exactly_one_terminal=True),
        make_attempt(mode="streaming", failure_category=FailureCategory.STREAM_NO_TERMINAL,
                     exactly_one_terminal=False),
    ]
    summary = bakeoff.summarize(attempts)["streaming"]
    assert summary["exactly_one_terminal_rate"] == 0.5
    assert summary["delta_count_mean"] == 5.0


def test_per_prompt_table_groups_by_prompt_and_mode():
    attempts = [
        make_attempt(prompt_id="a", total_s=1.0, checks_total=1, checks_passed=1),
        make_attempt(prompt_id="a", total_s=3.0, checks_total=1, checks_passed=0),
        make_attempt(prompt_id="b", mode="streaming",
                     failure_category=FailureCategory.TIMEOUT,
                     checks_total=1, checks_passed=0),
    ]
    rows = {(r["prompt_id"], r["mode"]): r for r in bakeoff.per_prompt_table(attempts)}
    assert rows[("a", "non_streaming")]["runs"] == 2
    assert rows[("a", "non_streaming")]["successes"] == 2
    assert rows[("a", "non_streaming")]["total_s_mean"] == 2.0
    assert rows[("a", "non_streaming")]["check_pass_rate"] == 0.5
    assert rows[("b", "streaming")]["failures"] == [FailureCategory.TIMEOUT]


# --------------------------------------------------------------------------- #
# Resource sampling degrades safely
# --------------------------------------------------------------------------- #


def test_sample_resources_without_pid_is_all_null():
    sample = bakeoff.sample_resources(None)
    assert sample["pid"] is None
    assert sample["gpu_dedicated_mb"] is None
    assert sample["process_working_set_mb"] is None


def test_powershell_helper_is_non_fatal_on_failure(monkeypatch):
    monkeypatch.setattr(bakeoff.platform, "system", lambda: "Linux")
    assert bakeoff._powershell("anything") is None
    assert bakeoff.find_gateway_pid(8111) is None


# --------------------------------------------------------------------------- #
# CLI argument surface
# --------------------------------------------------------------------------- #


def test_cli_requires_model_label():
    with pytest.raises(SystemExit):
        bakeoff.build_parser().parse_args(["--base-url", "http://127.0.0.1:8111"])


def test_cli_exposes_campaign_configuration_knobs():
    args = bakeoff.build_parser().parse_args([
        "--base-url", "http://127.0.0.1:8111",
        "--model-label", "qwen3-8b",
        "--prompt-suite", "suite.json",
        "--warmup", "2",
        "--repetitions", "3",
        "--mode", "streaming",
        "--output", "out.json",
    ])
    assert args.base_url == "http://127.0.0.1:8111"
    assert args.model_label == "qwen3-8b"
    assert args.prompt_suite == "suite.json"
    assert args.warmup == 2
    assert args.repetitions == 3
    assert args.mode == "streaming"
    assert args.output == "out.json"


def test_main_refuses_remote_base_url():
    with pytest.raises(SystemExit):
        bakeoff.main(["--base-url", "https://api.anthropic.com", "--model-label", "x"])
