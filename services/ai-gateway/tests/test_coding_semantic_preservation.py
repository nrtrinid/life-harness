"""Coding-lane semantic preservation across the text-only llama-server transport.

The coding lane must not change the response surface the caller asked for. These
tests pin the two halves of that contract:

* a caller-supplied system prompt reaches the llama-server translation boundary
  verbatim and alone — the lane shell is a default for callers that supply no
  system prompt, never a wrapper layered on top of one;
* bare (unfenced) upstream output is returned unchanged in both the non-stream
  and stream paths.

Upstream behavior is faked deterministically — no model, runtime, or GPU.
"""

from __future__ import annotations

import json
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from app.coding_chat import build_coding_history
from app.coding_models import CodingChatRequest
from app.config import Settings, get_settings
from app.prompt_loader import build_coding_system_prompt
from app.providers.llama_server_coding import LlamaServerCodingProvider, _payload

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

# Ordered deltas whose concatenation is exactly BARE_TYPESCRIPT.
BARE_TYPESCRIPT_DELTAS = [
    "function doubleEven(",
    "values: number[]",
    "): number[] {\n",
    "  return values.map(value => value * 2);\n",
    "}",
]


class _EchoServer(ThreadingHTTPServer):
    """Fake llama-server that replays a fixed body without adding formatting."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _EchoHandler)
        self.requests: list[dict[str, Any]] = []
        self.lock = threading.Lock()


class _EchoHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def fake(self) -> _EchoServer:
        return self.server  # type: ignore[return-value]

    def log_message(self, _format: str, *_args: object) -> None:
        return None

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        with self.fake.lock:
            self.fake.requests.append(body)

        if body.get("stream"):
            self.close_connection = True
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            for index, chunk in enumerate(BARE_TYPESCRIPT_DELTAS):
                finish = "stop" if index == len(BARE_TYPESCRIPT_DELTAS) - 1 else None
                frame = (
                    "data: "
                    + json.dumps(
                        {
                            "choices": [
                                {"delta": {"content": chunk}, "finish_reason": finish}
                            ]
                        }
                    )
                    + "\n\n"
                )
                self.wfile.write(frame.encode())
                self.wfile.flush()
            self.wfile.write(
                b'data: {"choices":[],"usage":'
                b'{"prompt_tokens":11,"completion_tokens":23}}\n\n'
            )
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        payload = json.dumps(
            {
                "choices": [
                    {"message": {"content": BARE_TYPESCRIPT}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 23},
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
        self.wfile.flush()


@pytest.fixture
def echo_server():
    server = _EchoServer()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _settings(base_url: str) -> Settings:
    return replace(
        get_settings(),
        coding_backend="llama_server",
        coding_llama_base_url=base_url,
        coding_llama_model="configured-coder",
        coding_llama_timeout_seconds=5.0,
        coding_llama_connect_timeout_seconds=0.2,
    )


def _code_only_request(**changes: Any) -> CodingChatRequest:
    value: dict[str, Any] = {
        "model_alias": "coding_fast",
        "system": CODE_ONLY_SYSTEM,
        "messages": [{"role": "user", "content": CODE_ONLY_PROMPT}],
        "max_tokens": 256,
        "temperature": 0.0,
    }
    value.update(changes)
    return CodingChatRequest.model_validate(value)


def _sse_events(chunks: list[str]) -> list[dict[str, Any]]:
    return [
        json.loads(block.strip()[len("data: ") :])
        for block in "".join(chunks).split("\n\n")
        if block.strip()
    ]


# 1. Outbound request preservation ------------------------------------------


def test_caller_system_reaches_boundary_verbatim_and_alone() -> None:
    system, history, latest = build_coding_history(_code_only_request())

    assert history == []
    assert latest == CODE_ONLY_PROMPT
    # Verbatim and sole — the caller's system prompt is not wrapped, re-titled,
    # truncated, or preceded by gateway-authored framing.
    assert system == CODE_ONLY_SYSTEM


def test_gateway_injects_no_competing_persona_or_formatting_instruction() -> None:
    system, _history, _latest = build_coding_history(_code_only_request())

    # No gateway-authored section heading around the caller's instructions.
    assert "Caller system instructions" not in system
    # No gateway-authored assistant persona competing with the caller's contract.
    assert "concise local coding assistant" not in system.lower()
    # And nothing of the gateway's own about the response surface.
    lowered = system.lower()
    surplus = lowered.replace(CODE_ONLY_SYSTEM.lower(), "")
    for injected in ("markdown", "fenced", "code block", "```"):
        assert injected not in surplus, f"gateway injected {injected!r} into the system prompt"


def test_outbound_llama_payload_preserves_caller_constraints(echo_server) -> None:
    _server, base_url = echo_server
    settings = _settings(base_url)
    payload = _payload(_code_only_request(), settings, stream=False)

    system_messages = [m for m in payload["messages"] if m["role"] == "system"]
    user_messages = [m for m in payload["messages"] if m["role"] == "user"]
    assert len(system_messages) == 1
    assert len(user_messages) == 1
    # User message is forwarded byte-identically — never rewritten or wrapped.
    assert user_messages[0]["content"] == CODE_ONLY_PROMPT
    # System message is the caller's constraints, verbatim and alone.
    assert system_messages[0]["content"] == CODE_ONLY_SYSTEM
    # Generation surface is untouched by the lane.
    assert payload["temperature"] == 0.0
    assert payload["max_tokens"] == 256
    assert payload["stream"] is False
    assert "response_format" not in payload
    assert "grammar" not in payload
    assert "stop" not in payload


def test_caller_system_absent_falls_back_to_lane_shell() -> None:
    """The shell remains the lane default when the caller governs nothing."""
    system, _history, _latest = build_coding_history(_code_only_request(system=None))
    assert system == build_coding_system_prompt()
    assert "concise local coding assistant" in system.lower()


def test_blank_caller_system_falls_back_to_lane_shell() -> None:
    system, _history, _latest = build_coding_history(_code_only_request(system="   \n "))
    assert system == build_coding_system_prompt()


# 2. Non-streaming semantic preservation ------------------------------------


def test_non_stream_returns_bare_typescript_unchanged(echo_server) -> None:
    server, base_url = echo_server
    provider = LlamaServerCodingProvider(_settings(base_url))

    response = provider.coding_chat(_code_only_request())

    assert len(response.content) == 1
    text = response.content[0].text
    assert text == BARE_TYPESCRIPT
    assert "```" not in text
    assert response.stop_reason == "end_turn"
    assert response.usage.output_tokens == 23
    assert len(server.requests) == 1


# 3. Streaming semantic preservation ----------------------------------------


def test_stream_reconstructs_bare_typescript_without_inserted_markdown(
    echo_server,
) -> None:
    _server, base_url = echo_server
    provider = LlamaServerCodingProvider(_settings(base_url))

    events = _sse_events(list(provider.coding_chat_stream(_code_only_request())))

    assert [e["type"] for e in events][0] == "start"
    deltas = [e for e in events if e["type"] == "delta"]
    terminals = [e for e in events if e["type"] == "done"]

    # Ordered deltas, exactly as the upstream produced them.
    assert [d["text"] for d in deltas] == BARE_TYPESCRIPT_DELTAS
    # Exact reconstruction, no inserted Markdown.
    reconstructed = "".join(d["text"] for d in deltas)
    assert reconstructed == BARE_TYPESCRIPT
    assert "```" not in reconstructed
    # Exactly one terminal event, and nothing after it.
    assert len(terminals) == 1
    assert events[-1]["type"] == "done"
    assert terminals[0]["stop_reason"] == "end_turn"
    assert terminals[0]["usage"]["output_tokens"] == 23
    assert not any(e["type"] == "error" for e in events)
