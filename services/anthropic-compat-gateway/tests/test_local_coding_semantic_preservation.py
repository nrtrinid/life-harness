"""ACGW must inherit the coding lane's output surface without reframing it.

ai-gateway owns the coding system-prompt composition. ACGW's only job on this
lane is transport: forward the caller's system prompt and messages unchanged, and
return upstream assistant text unchanged. These tests pin that ACGW adds no
Markdown framing of its own in either the non-stream or stream path.
"""

from __future__ import annotations

import json

import httpx

from app.models import Message, MessagesRequest
from app.providers.local_coding import LocalCodingProvider
from app.upstream.coding_client import CodingClient
from tests.conftest import make_settings

BARE_TYPESCRIPT = (
    "function doubleEven(values: number[]): number[] {\n"
    "  return values.map(value => value * 2);\n"
    "}"
)

CODE_ONLY_SYSTEM = (
    "Return only the TypeScript function.\n"
    "Do not use Markdown fences.\n"
    "Do not include prose."
)

CODE_ONLY_PROMPT = (
    "Write a TypeScript function with the exact signature "
    "function doubleEven(values: number[]): number[]."
)

BARE_TYPESCRIPT_DELTAS = [
    "function doubleEven(",
    "values: number[]",
    "): number[] {\n",
    "  return values.map(value => value * 2);\n",
    "}",
]


def _provider_with_handler(handler) -> LocalCodingProvider:
    client = CodingClient(
        base_url="http://127.0.0.1:8111",
        timeout=5.0,
        connect_timeout=1.0,
        max_response_bytes=65536,
        transport=httpx.MockTransport(handler),
    )
    settings = make_settings(provider="local_coding", enable_local_coding=True)
    return LocalCodingProvider(settings, client=client)


def _code_only_request(*, stream: bool = False) -> MessagesRequest:
    return MessagesRequest(
        model="local-qwen-coding",
        max_tokens=256,
        temperature=0.0,
        stream=stream,
        system=CODE_ONLY_SYSTEM,
        messages=[Message(role="user", content=CODE_ONLY_PROMPT)],
    )


def _sse_bytes(events: list[dict]) -> bytes:
    return b"".join(
        f"data: {json.dumps(e, ensure_ascii=False)}\n\n".encode("utf-8") for e in events
    )


def test_acgw_forwards_caller_system_and_prompt_unchanged() -> None:
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["payload"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "id": "coding_abc",
                "model_alias": "coding_fast",
                "content": [{"type": "text", "text": BARE_TYPESCRIPT}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 11, "output_tokens": 23},
            },
        )

    provider = _provider_with_handler(handler)
    try:
        provider.complete(_code_only_request(), scenario="local")
    finally:
        provider.close()

    payload = seen["payload"]
    assert payload["system"] == CODE_ONLY_SYSTEM
    assert payload["messages"] == [{"role": "user", "content": CODE_ONLY_PROMPT}]
    assert "Caller system instructions" not in json.dumps(payload)
    assert "```" not in json.dumps(payload)


def test_acgw_non_stream_preserves_bare_typescript() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "coding_abc",
                "model_alias": "coding_fast",
                "content": [{"type": "text", "text": BARE_TYPESCRIPT}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 11, "output_tokens": 23},
            },
        )

    provider = _provider_with_handler(handler)
    try:
        response = provider.complete(_code_only_request(), scenario="local")
    finally:
        provider.close()

    assert len(response.content) == 1
    assert response.content[0]["text"] == BARE_TYPESCRIPT
    assert "```" not in response.content[0]["text"]
    assert response.stop_reason == "end_turn"
    assert response.usage.output_tokens == 23


def test_acgw_stream_preserves_bare_typescript_deltas() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/ai/coding/chat/stream"
        events: list[dict] = [
            {"type": "start", "id": "coding_1", "model_alias": "coding_fast"}
        ]
        events.extend({"type": "delta", "text": chunk} for chunk in BARE_TYPESCRIPT_DELTAS)
        events.append(
            {
                "type": "done",
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 11, "output_tokens": 23},
            }
        )
        return httpx.Response(
            200,
            content=_sse_bytes(events),
            headers={"content-type": "text/event-stream"},
        )

    provider = _provider_with_handler(handler)
    try:
        events = list(provider.stream_events(_code_only_request(stream=True), scenario="local"))
    finally:
        provider.close()

    names = [name for name, _ in events]
    assert names == [
        "message_start",
        "content_block_start",
        *["content_block_delta"] * len(BARE_TYPESCRIPT_DELTAS),
        "content_block_stop",
        "message_delta",
        "message_stop",
    ]

    deltas = [payload for name, payload in events if name == "content_block_delta"]
    assert [d["delta"]["text"] for d in deltas] == BARE_TYPESCRIPT_DELTAS
    reconstructed = "".join(d["delta"]["text"] for d in deltas)
    assert reconstructed == BARE_TYPESCRIPT
    assert "```" not in reconstructed

    # Exactly one terminal event, and nothing after it.
    assert names.count("message_stop") == 1
    assert names[-1] == "message_stop"
