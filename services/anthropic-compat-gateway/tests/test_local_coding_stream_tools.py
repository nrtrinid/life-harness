"""Buffered Anthropic SSE tests for the local coding tool path."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from app.models import ContentBlock, Message, MessagesRequest, ToolDefinition
from app.providers.base import PreStreamProviderError
from app.providers.local_coding import LocalCodingProvider
from app.translate.coding_stream_tools import encode_coding_response
from app.upstream.coding_client import CodingClient
from tests.conftest import make_settings


def _tool(name: str = "Read") -> ToolDefinition:
    return ToolDefinition(
        name=name,
        description="Read a file.",
        input_schema={
            "type": "object",
            "properties": {"file_path": {"type": "string"}},
            "required": ["file_path"],
            "additionalProperties": False,
        },
    )


def _provider(
    handler: Any,
    *,
    enabled: bool = True,
) -> LocalCodingProvider:
    client = CodingClient(
        base_url="http://127.0.0.1:8111",
        timeout=5.0,
        connect_timeout=1.0,
        max_response_bytes=65536,
        transport=httpx.MockTransport(handler),
    )
    settings = make_settings(
        provider="local_coding",
        enable_local_coding=True,
        enable_local_coding_stream_tools=enabled,
    )
    return LocalCodingProvider(settings, client=client)


def _request(
    *,
    messages: list[Message] | None = None,
    tools: list[ToolDefinition] | None = None,
) -> MessagesRequest:
    return MessagesRequest(
        model="local-qwen-coding",
        max_tokens=128,
        stream=True,
        messages=messages or [Message(role="user", content="Inspect the file.")],
        tools=tools or [_tool()],
        tool_choice={"type": "auto"},
    )


def _tool_payload(tool_id: str = "native_read_1") -> dict[str, Any]:
    return {
        "id": "coding_1",
        "model_alias": "coding_fast",
        "content": [
            {
                "type": "tool_use",
                "id": tool_id,
                "name": "Read",
                "input": {"file_path": "C:/repo/file.py"},
            }
        ],
        "stop_reason": "tool_use",
        "usage": {"input_tokens": 19, "output_tokens": 7},
    }


def test_streamed_tool_result_uses_buffered_json_upstream_and_exact_id() -> None:
    seen: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content.decode("utf-8")))
        assert request.url.path == "/ai/coding/chat"
        return httpx.Response(200, json=_tool_payload())

    provider = _provider(handler)
    try:
        events = list(provider.stream_events(_request(), scenario="local"))
    finally:
        provider.close()

    assert seen[0]["stream"] is False
    assert [name for name, _ in events] == [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
    ]
    start = events[1][1]["content_block"]
    delta = events[2][1]["delta"]
    assert start == {
        "type": "tool_use",
        "id": "native_read_1",
        "name": "Read",
        "input": {},
    }
    assert json.loads(delta["partial_json"]) == {
        "file_path": "C:/repo/file.py"
    }
    assert events[4][1]["delta"]["stop_reason"] == "tool_use"


def test_read_result_continuation_reaches_buffered_final_text() -> None:
    seen: list[dict[str, Any]] = []
    tool_id = "native_read_1"

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen.append(body)
        last_content = body["messages"][-1]["content"]
        if isinstance(last_content, list) and any(
            block.get("type") == "tool_result" for block in last_content
        ):
            return httpx.Response(
                200,
                json={
                    "id": "coding_2",
                    "model_alias": "coding_fast",
                    "content": [{"type": "text", "text": "Final answer: one"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 31, "output_tokens": 4},
                },
            )
        return httpx.Response(200, json=_tool_payload(tool_id))

    provider = _provider(handler)
    try:
        first = list(provider.stream_events(_request(), scenario="local"))
        assert first[1][1]["content_block"]["id"] == tool_id
        continuation = _request(
            messages=[
                Message(role="user", content="Inspect the file."),
                Message(
                    role="assistant",
                    content=[
                        ContentBlock(
                            type="tool_use",
                            id=tool_id,
                            name="Read",
                            input={"file_path": "C:/repo/file.py"},
                        )
                    ],
                ),
                Message(
                    role="user",
                    content=[
                        ContentBlock(
                            type="tool_result",
                            tool_use_id=tool_id,
                            content="one",
                        )
                    ],
                ),
            ]
        )
        final = list(provider.stream_events(continuation, scenario="local"))
    finally:
        provider.close()

    assistant = seen[1]["messages"][1]["content"][0]
    result = seen[1]["messages"][2]["content"][0]
    assert assistant["id"] == result["tool_use_id"] == tool_id
    assert [name for name, _ in final] == [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
    ]
    text = "".join(
        payload["delta"]["text"]
        for name, payload in final
        if name == "content_block_delta"
    )
    assert text == "Final answer: one"
    assert final[4][1]["delta"]["stop_reason"] == "end_turn"


def test_stream_tool_gate_and_allowlist_fail_before_upstream() -> None:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(500)

    disabled = _provider(handler, enabled=False)
    try:
        with pytest.raises(PreStreamProviderError, match="deferred"):
            disabled.plan(_request(), scenario="local")
    finally:
        disabled.close()

    enabled = _provider(handler)
    try:
        with pytest.raises(PreStreamProviderError, match="outside the allowlist"):
            enabled.plan(
                _request(tools=[_tool("WebFetch")]),
                scenario="local",
            )
    finally:
        enabled.close()
    assert calls == 0


def test_buffered_upstream_failure_is_still_pre_stream() -> None:
    provider = _provider(lambda _request: httpx.Response(503, text="busy"))
    stream = provider.stream_events(_request(), scenario="local")
    try:
        with pytest.raises(PreStreamProviderError) as raised:
            next(stream)
        assert raised.value.status_code == 503
    finally:
        stream.close()
        provider.close()


@pytest.mark.parametrize(
    "blocks",
    [
        [
            {"type": "tool_use", "id": "one", "name": "Read", "input": {}},
            {"type": "tool_use", "id": "two", "name": "Read", "input": {}},
        ],
        [
            {"type": "text", "text": "ambiguous"},
            {"type": "tool_use", "id": "one", "name": "Read", "input": {}},
        ],
        [
            {"type": "tool_use", "id": "one", "name": "Read", "input": "bad"},
        ],
    ],
)
def test_adapter_rejects_parallel_ambiguous_or_malformed_tool_blocks(
    blocks: list[dict[str, Any]],
) -> None:
    with pytest.raises(PreStreamProviderError):
        encode_coding_response(
            message_id="msg_1",
            model="local-qwen-coding",
            content_blocks=blocks,
            stop_reason="tool_use",
        )


def test_bash_tool_name_reaches_upstream_when_stream_tools_enabled() -> None:
    # Complements test_stream_tool_gate_and_allowlist_fail_before_upstream:
    # Bash is now a legitimate name at this pre-check layer (the exact-match
    # command validation is ai-gateway's job, not ACGW's) while a genuinely
    # unapproved name is still rejected before any upstream call.
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=_tool_payload())

    provider = _provider(handler)
    try:
        events = list(
            provider.stream_events(
                _request(tools=[_tool("Read"), _tool("Bash")]),
                scenario="local",
            )
        )
    finally:
        provider.close()
    assert calls == 1
    assert events[0][0] == "message_start"


def test_write_tool_name_reaches_upstream_when_stream_tools_enabled() -> None:
    # Same pre-check-layer relationship as Bash above: "Write" is a
    # legitimate name here (create-only path/content enforcement is
    # ai-gateway's job, not ACGW's) while a genuinely unapproved name is
    # still rejected before any upstream call.
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=_tool_payload())

    provider = _provider(handler)
    try:
        events = list(
            provider.stream_events(
                _request(tools=[_tool("Read"), _tool("Write")]),
                scenario="local",
            )
        )
    finally:
        provider.close()
    assert calls == 1
    assert events[0][0] == "message_start"
