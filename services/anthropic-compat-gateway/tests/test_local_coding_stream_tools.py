"""Coding Slice C3 — streamed local tool use over buffered generation.

Fake upstream only (httpx MockTransport). No GPU, no network, no filesystem
tool execution anywhere in these tests.
"""

from __future__ import annotations

import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import build_app
from app.models import ContentBlock, MessagesRequest, Message, ToolDefinition
from app.providers.base import PreStreamProviderError
from app.providers.local_coding import LocalCodingProvider
from app.translate.coding_stream_tools import (
    encode_coding_response,
    encode_text_result,
    encode_tool_use_result,
)
from app.upstream.coding_client import CodingClient

READ_SCHEMA = {
    "type": "object",
    "properties": {"file_path": {"type": "string"}},
    "required": ["file_path"],
}
EDIT_SCHEMA = {
    "type": "object",
    "properties": {
        "file_path": {"type": "string"},
        "old_string": {"type": "string"},
        "new_string": {"type": "string"},
    },
    "required": ["file_path", "old_string", "new_string"],
}


def tool(name: str = "Read", schema: dict | None = None) -> ToolDefinition:
    return ToolDefinition(
        name=name,
        description=f"{name} a file",
        input_schema=schema if schema is not None else READ_SCHEMA,
    )


def settings(*, stream_tools: bool = True) -> Settings:
    return Settings(
        provider="local_coding", host="127.0.0.1", port=8131,
        auth_token="", allow_no_auth=True, enable_real=False, log_bodies=False,
        max_input_chars=100_000, enable_local_coding=True,
        local_coding_base_url="http://127.0.0.1:8111",
        local_coding_timeout_seconds=30.0,
        local_coding_connect_timeout_seconds=5.0,
        local_coding_max_response_bytes=1_048_576,
        local_coding_model_alias="local-qwen-coding",
        enable_local_coding_stream_tools=stream_tools,
    )


def upstream_text(text: str) -> dict:
    return {"id": "coding_x", "model_alias": "coding_fast",
            "content": [{"type": "text", "text": text}],
            "stop_reason": "end_turn", "usage": {"input_tokens": 0, "output_tokens": 0}}


def upstream_tool(tool_id: str, name: str, tool_input: dict) -> dict:
    return {"id": "coding_x", "model_alias": "coding_fast",
            "content": [{"type": "tool_use", "id": tool_id, "name": name,
                         "input": tool_input}],
            "stop_reason": "tool_use", "usage": {"input_tokens": 0, "output_tokens": 0}}


def make_provider(handler, *, stream_tools: bool = True) -> LocalCodingProvider:
    client = CodingClient(base_url="http://127.0.0.1:8111", timeout=5.0,
                          connect_timeout=1.0, max_response_bytes=1_048_576,
                          transport=httpx.MockTransport(handler))
    return LocalCodingProvider(settings(stream_tools=stream_tools), client=client)


def stream_request(*, tools=None, messages=None, model="local-qwen-coding") -> MessagesRequest:
    return MessagesRequest(
        model=model, max_tokens=512, stream=True,
        messages=messages or [Message(role="user", content="Read demo.txt")],
        tools=tools if tools is not None else [tool()],
    )


def names(events) -> list[str]:
    return [name for name, _ in events]


def accumulate(events) -> dict:
    """Reconstruct the final Anthropic message from an SSE event sequence."""
    message: dict = {}
    blocks: list[dict] = []
    for name, payload in events:
        if name == "message_start":
            message = dict(payload["message"])
            blocks = []
        elif name == "content_block_start":
            blocks.append(dict(payload["content_block"]))
        elif name == "content_block_delta":
            delta = payload["delta"]
            idx = payload["index"]
            if delta["type"] == "text_delta":
                blocks[idx]["text"] = blocks[idx].get("text", "") + delta["text"]
            elif delta["type"] == "input_json_delta":
                blocks[idx].setdefault("_json", "")
                blocks[idx]["_json"] += delta["partial_json"]
        elif name == "message_delta":
            message["stop_reason"] = payload["delta"]["stop_reason"]
    for b in blocks:
        if "_json" in b:
            b["input"] = json.loads(b.pop("_json"))
    message["content"] = blocks
    return message


# ===================================================================== 1-6 order


def test_01_final_text_event_order():
    events = encode_text_result(message_id="msg_1", model="m", text="hello world")
    assert names(events) == [
        "message_start", "content_block_start", "content_block_delta",
        "content_block_stop", "message_delta", "message_stop",
    ]


def test_02_tool_use_event_order():
    events = encode_tool_use_result(message_id="msg_1", model="m", tool_id="toolu_1",
                                    tool_name="Read", tool_input={"file_path": "a.txt"})
    assert names(events) == [
        "message_start", "content_block_start", "content_block_delta",
        "content_block_stop", "message_delta", "message_stop",
    ]
    assert events[1][1]["content_block"]["type"] == "tool_use"
    assert events[4][1]["delta"]["stop_reason"] == "tool_use"


def test_03_all_block_indexes_are_consistent():
    for events in (
        encode_text_result(message_id="m", model="m", text="a" * 500),
        encode_tool_use_result(message_id="m", model="m", tool_id="t",
                               tool_name="Read", tool_input={"file_path": "a"}),
    ):
        indexes = {p["index"] for n, p in events if "index" in p}
        assert indexes == {0}


def test_04_exactly_one_message_start():
    events = encode_text_result(message_id="m", model="m", text="x" * 300)
    assert names(events).count("message_start") == 1


def test_05_exactly_one_message_stop_on_success():
    events = encode_tool_use_result(message_id="m", model="m", tool_id="t",
                                    tool_name="Edit", tool_input={})
    assert names(events).count("message_stop") == 1


def test_06_no_message_stop_after_streamed_error(monkeypatch):
    """A backend failure is raised before any event, so no partial stream exists."""
    def handler(request):
        return httpx.Response(503, json={"detail": "not ready"})

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError):
        provider.prepare_stream(stream_request(), scenario="local")


# ==================================================================== 7-14 JSON


@pytest.mark.parametrize("tool_input", [
    {},
    {"file_path": "a.txt"},
    {"file_path": "a.txt", "old_string": "x", "new_string": "y"},
    {"file_path": r"C:\Users\demo\file.txt", "old_string": 'say "hi"\n', "new_string": "ok"},
    {"file_path": "café/日本語.txt", "old_string": "α", "new_string": "β"},
])
def test_07_to_11_tool_json_roundtrips_exactly(tool_input):
    events = encode_tool_use_result(message_id="m", model="m", tool_id="t",
                                    tool_name="Edit", tool_input=tool_input)
    rebuilt = accumulate(events)
    assert rebuilt["content"][0]["input"] == tool_input


def test_12_large_legal_argument_is_emitted_as_valid_json():
    big = {"file_path": "a.txt", "old_string": "x" * 6000, "new_string": "y"}
    events = encode_tool_use_result(message_id="m", model="m", tool_id="t",
                                    tool_name="Edit", tool_input=big)
    assert accumulate(events)["content"][0]["input"] == big


def test_13_oversized_arguments_rejected_upstream_not_encoded():
    """Size limits belong to the proven ai-gateway contract; ACGW surfaces them."""
    def handler(request):
        return httpx.Response(400, json={"detail": "tool input exceeds maximum size"})

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert exc.value.status_code == 400


def test_14_malformed_internal_result_rejected_before_sse():
    """stop_reason=tool_use with no tool block must not produce a stream."""
    with pytest.raises(PreStreamProviderError):
        encode_coding_response(message_id="m", model="m",
                               content_blocks=[{"type": "text", "text": "hi"}],
                               stop_reason="tool_use")


def test_14b_multiple_tool_blocks_rejected():
    with pytest.raises(PreStreamProviderError) as exc:
        encode_coding_response(
            message_id="m", model="m", stop_reason="tool_use",
            content_blocks=[
                {"type": "tool_use", "id": "a", "name": "Read", "input": {}},
                {"type": "tool_use", "id": "b", "name": "Read", "input": {}},
            ])
    assert "more than one tool_use" in str(exc.value)


def test_14c_missing_tool_id_rejected():
    with pytest.raises(PreStreamProviderError):
        encode_tool_use_result(message_id="m", model="m", tool_id="",
                               tool_name="Read", tool_input={})


def test_14d_empty_text_result_rejected():
    with pytest.raises(PreStreamProviderError):
        encode_text_result(message_id="m", model="m", text="   ")


def test_14e_truncated_result_reports_max_tokens_not_end_turn():
    """A truncated answer must not be presented as a clean completion."""
    events = encode_coding_response(
        message_id="m", model="m", stop_reason="max_tokens",
        content_blocks=[{"type": "text", "text": "partial answer"}])
    assert accumulate(events)["stop_reason"] == "max_tokens"


def test_14f_normal_text_still_reports_end_turn():
    events = encode_coding_response(
        message_id="m", model="m", stop_reason="end_turn",
        content_blocks=[{"type": "text", "text": "done"}])
    assert accumulate(events)["stop_reason"] == "end_turn"


# ============================================================= 15-20 continuation


def test_15_read_call_then_result_then_final_text():
    calls = []

    def handler(request):
        payload = json.loads(request.content.decode())
        calls.append(payload)
        if len(calls) == 1:
            return httpx.Response(200, json=upstream_tool("toolu_A", "Read",
                                                          {"file_path": "demo.txt"}))
        return httpx.Response(200, json=upstream_text("The file says hello."))

    provider = make_provider(handler)

    first = provider.prepare_stream(stream_request(), scenario="local")
    msg = accumulate(first)
    assert msg["stop_reason"] == "tool_use"
    tool_id = msg["content"][0]["id"]
    assert tool_id == "toolu_A"

    follow = stream_request(messages=[
        Message(role="user", content="Read demo.txt"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id=tool_id, name="Read",
                         input={"file_path": "demo.txt"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id=tool_id, content="hello")]),
    ])
    second = accumulate(provider.prepare_stream(follow, scenario="local"))
    assert second["stop_reason"] == "end_turn"
    assert "hello" in second["content"][0]["text"]


def test_16_read_then_edit_then_final_text():
    seq = [
        upstream_tool("toolu_R", "Read", {"file_path": "demo.txt"}),
        upstream_tool("toolu_E", "Edit", {"file_path": "demo.txt",
                                          "old_string": "a", "new_string": "b"}),
        upstream_text("Replaced a with b."),
    ]
    state = {"i": 0}

    def handler(request):
        payload = seq[state["i"]]
        state["i"] += 1
        return httpx.Response(200, json=payload)

    provider = make_provider(handler)
    tools = [tool("Read"), tool("Edit", EDIT_SCHEMA)]

    m1 = accumulate(provider.prepare_stream(stream_request(tools=tools), scenario="local"))
    assert m1["content"][0]["name"] == "Read"

    msgs = [
        Message(role="user", content="Rename a to b in demo.txt"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_R", name="Read",
                         input={"file_path": "demo.txt"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_R", content="a")]),
    ]
    m2 = accumulate(provider.prepare_stream(
        stream_request(tools=tools, messages=msgs), scenario="local"))
    assert m2["stop_reason"] == "tool_use"
    assert m2["content"][0]["name"] == "Edit"

    msgs += [
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_E", name="Edit",
                         input={"file_path": "demo.txt", "old_string": "a",
                                "new_string": "b"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_E", content="ok")]),
    ]
    m3 = accumulate(provider.prepare_stream(
        stream_request(tools=tools, messages=msgs), scenario="local"))
    assert m3["stop_reason"] == "end_turn"


def test_17_mismatched_tool_use_id_rejected():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    bad = stream_request(messages=[
        Message(role="user", content="go"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_A", name="Read",
                         input={"file_path": "a"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_WRONG", content="x")]),
    ])
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(bad, scenario="local")
    assert "unknown tool_use_id" in str(exc.value)


def test_18_duplicate_tool_result_rejected():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    dup = stream_request(messages=[
        Message(role="user", content="go"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_A", name="Read",
                         input={"file_path": "a"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_A", content="x"),
            ContentBlock(type="tool_result", tool_use_id="toolu_A", content="y")]),
    ])
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(dup, scenario="local")
    assert "duplicate tool_result" in str(exc.value)


def test_19_tool_result_without_preceding_tool_use_rejected():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    orphan = stream_request(messages=[
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_ghost", content="x")]),
    ])
    with pytest.raises(PreStreamProviderError):
        provider.prepare_stream(orphan, scenario="local")


def test_20_unresolved_tool_use_before_new_prompt_rejected():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    unresolved = stream_request(messages=[
        Message(role="user", content="go"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_A", name="Read",
                         input={"file_path": "a"})]),
        Message(role="user", content="never mind, something else"),
    ])
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(unresolved, scenario="local")
    assert "unresolved tool_use" in str(exc.value)


# ============================================================ 21-28 gates/allowlist


def test_21_acgw_gate_off_keeps_existing_rejection():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")),
                             stream_tools=False)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert "tool streaming is deferred" in str(exc.value)


def test_22_ai_gateway_gate_off_fails_closed_before_any_event():
    """ai-gateway rejects with the C1 message; ACGW surfaces it as an HTTP error."""
    def handler(request):
        return httpx.Response(503, json={"detail":
            "Coding structured tools are not available on the OpenVINO backend "
            "(Slice C1)."})

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert exc.value.status_code == 503


def test_23_read_allowed():
    provider = make_provider(
        lambda r: httpx.Response(200, json=upstream_tool("t", "Read", {"file_path": "a"})))
    events = provider.prepare_stream(stream_request(tools=[tool("Read")]), scenario="local")
    assert accumulate(events)["content"][0]["name"] == "Read"


def test_24_edit_allowed():
    provider = make_provider(
        lambda r: httpx.Response(200, json=upstream_tool("t", "Edit",
                                                         {"file_path": "a", "old_string": "x",
                                                          "new_string": "y"})))
    events = provider.prepare_stream(
        stream_request(tools=[tool("Edit", EDIT_SCHEMA)]), scenario="local")
    assert accumulate(events)["content"][0]["name"] == "Edit"


@pytest.mark.parametrize("forbidden", ["Bash", "Write", "Glob", "Grep", "WebFetch"])
def test_25_26_forbidden_tools_rejected(forbidden):
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=upstream_text("x"))

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(
            stream_request(tools=[tool(forbidden, {"type": "object"})]), scenario="local")
    assert "allowlist" in str(exc.value)
    assert calls == [], "model must not be invoked for a forbidden tool"


def test_27_mixed_allowed_and_forbidden_set_rejected():
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=upstream_text("x"))

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(
            stream_request(tools=[tool("Read"), tool("Bash", {"type": "object"})]),
            scenario="local")
    assert "Bash" in str(exc.value)
    assert calls == [], "one forbidden tool must fail the whole request"


def test_28_parallel_tool_calls_rejected():
    """Two tool_use blocks in one assistant turn are invalid."""
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    parallel = stream_request(messages=[
        Message(role="user", content="go"),
        Message(role="assistant", content=[
            ContentBlock(type="tool_use", id="toolu_A", name="Read", input={"file_path": "a"}),
            ContentBlock(type="tool_use", id="toolu_B", name="Read", input={"file_path": "b"})]),
        Message(role="user", content=[
            ContentBlock(type="tool_result", tool_use_id="toolu_A", content="x")]),
    ])
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(parallel, scenario="local")
    assert "more than one tool_use" in str(exc.value)


# ================================================================= 29-34 regression


def test_29_tool_free_stream_declines_c3_and_uses_existing_path():
    provider = make_provider(lambda r: httpx.Response(200, json=upstream_text("x")))
    plain = MessagesRequest(model="local-qwen-coding", max_tokens=64, stream=True,
                            messages=[Message(role="user", content="hi")])
    assert provider.prepare_stream(plain, scenario="local") is None


def test_30_non_streaming_tools_unchanged():
    provider = make_provider(
        lambda r: httpx.Response(200, json=upstream_tool("t", "Read", {"file_path": "a"})))
    req = MessagesRequest(model="local-qwen-coding", max_tokens=64, stream=False,
                          messages=[Message(role="user", content="Read a")],
                          tools=[tool()])
    assert provider.prepare_stream(req, scenario="local") is None
    resp = provider.complete(req, scenario="local")
    assert resp.stop_reason == "tool_use"


def test_31_32_fake_and_mock_paths_unaffected():
    from app.providers.mock import MockProvider

    app = build_app(Settings(
        provider="mock", host="127.0.0.1", port=8131, auth_token="",
        allow_no_auth=True, enable_real=False, log_bodies=False,
        max_input_chars=100_000))
    with TestClient(app) as http:
        r = http.post("/v1/messages", json={
            "model": "acgw-mock-text", "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}]})
        assert r.status_code == 200
    assert MockProvider is not None


def test_33_upstream_body_stays_non_streaming_for_c3():
    """C3 streams the client protocol; the backend call must stay non-streaming."""
    seen = {}

    def handler(request):
        seen.update(json.loads(request.content.decode()))
        return httpx.Response(200, json=upstream_tool("t", "Read", {"file_path": "a"}))

    provider = make_provider(handler)
    provider.prepare_stream(stream_request(), scenario="local")
    assert seen["stream"] is False
    assert seen["model_alias"] == "coding_fast"


def test_34_no_execution_primitive_in_stream_encoder():
    import inspect

    from app.translate import coding_stream_tools

    source = inspect.getsource(coding_stream_tools)
    for banned in ("subprocess", "os.system", "popen", "open(", "Path(", "shutil",
                   "eval(", "exec("):
        assert banned not in source


# ========================================================== 35-40 failure lifecycle


@pytest.mark.parametrize("status", [400, 422])
def test_35_backend_4xx_before_stream_is_typed_http_error(status):
    provider = make_provider(lambda r: httpx.Response(status, json={"detail": "bad"}))
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert exc.value.status_code == status


def test_36_backend_5xx_before_stream_is_typed_http_error():
    provider = make_provider(lambda r: httpx.Response(500, json={"detail": "boom"}))
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert exc.value.status_code == 500


def test_37_backend_transport_failure_is_typed_before_stream():
    def handler(request):
        raise httpx.ConnectError("refused")

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError) as exc:
        provider.prepare_stream(stream_request(), scenario="local")
    assert exc.value.status_code == 502


def test_38_39_events_are_fully_materialized_before_streaming_begins():
    """Buffered design: nothing is in flight while events are emitted.

    A client disconnect during emission therefore cannot strand a generation
    or hold the shared OpenVINO lock.
    """
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=upstream_tool("t", "Read", {"file_path": "a"}))

    provider = make_provider(handler)
    events = provider.prepare_stream(stream_request(), scenario="local")
    assert isinstance(events, list)                     # not a lazy generator
    assert calls == [1], "backend already completed before any event is sent"
    assert names(events)[-1] == "message_stop"


def test_40_later_request_succeeds_after_an_earlier_failure():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        if state["n"] == 1:
            return httpx.Response(503, json={"detail": "busy"})
        return httpx.Response(200, json=upstream_tool("t", "Read", {"file_path": "a"}))

    provider = make_provider(handler)
    with pytest.raises(PreStreamProviderError):
        provider.prepare_stream(stream_request(), scenario="local")
    events = provider.prepare_stream(stream_request(), scenario="local")
    assert accumulate(events)["stop_reason"] == "tool_use"


# ============================================================== HTTP-level wiring


def test_http_streamed_tool_use_reaches_the_client_as_sse():
    def handler(request):
        return httpx.Response(200, json=upstream_tool("toolu_HTTP", "Read",
                                                      {"file_path": "demo.txt"}))

    cfg = settings()
    client = CodingClient(base_url="http://127.0.0.1:8111", timeout=5.0,
                          connect_timeout=1.0, max_response_bytes=1_048_576,
                          transport=httpx.MockTransport(handler))
    app = build_app(cfg)
    with TestClient(app) as http:
        http.app.state.provider = LocalCodingProvider(cfg, client=client)
        r = http.post("/v1/messages", json={
            "model": "local-qwen-coding", "max_tokens": 256, "stream": True,
            "messages": [{"role": "user", "content": "Read demo.txt"}],
            "tools": [{"name": "Read", "description": "Read a file",
                       "input_schema": READ_SCHEMA}]})
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/event-stream")
        body = r.text
        assert "event: message_start" in body
        assert '"type": "tool_use"' in body
        assert "toolu_HTTP" in body
        assert "input_json_delta" in body
        assert "event: message_stop" in body


def test_http_gate_off_returns_http_error_not_sse():
    def handler(request):
        return httpx.Response(200, json=upstream_text("x"))

    cfg = settings(stream_tools=False)
    client = CodingClient(base_url="http://127.0.0.1:8111", timeout=5.0,
                          connect_timeout=1.0, max_response_bytes=1_048_576,
                          transport=httpx.MockTransport(handler))
    app = build_app(cfg)
    with TestClient(app) as http:
        http.app.state.provider = LocalCodingProvider(cfg, client=client)
        r = http.post("/v1/messages", json={
            "model": "local-qwen-coding", "max_tokens": 256, "stream": True,
            "messages": [{"role": "user", "content": "Read demo.txt"}],
            "tools": [{"name": "Read", "description": "Read a file",
                       "input_schema": READ_SCHEMA}]})
        assert r.status_code == 400
        assert "tool streaming is deferred" in r.text
