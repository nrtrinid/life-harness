"""Deterministic loopback HTTP tests for the external coding provider."""

from __future__ import annotations

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.coding_models import CodingChatRequest
from app.coding_provider import create_coding_provider
from app.config import (
    DEFAULT_CODING_LLAMA_BASE_URL,
    Settings,
    get_settings,
    validate_coding_llama_base_url,
)
from app.main import app, create_provider, get_coding_provider, get_provider
from app.providers.base import ProviderInputError, ProviderNotReadyError, ProviderParseError
from app.providers.llama_server_coding import (
    CODING_LLAMA_HEALTH_MAX_RESPONSE_BYTES,
    LlamaServerCodingProvider,
    _client,
)


class _FakeServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _FakeHandler)
        self.requests: list[dict[str, Any]] = []
        self.requests_lock = threading.Lock()
        self.health_status = 200
        self.health_body = json.dumps({"status": "ok"}).encode()
        self.health_delay = 0.0
        self.cancel_release = threading.Event()
        self.upstream_closed = threading.Event()


class _FakeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_one_request(self) -> None:
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.fake.upstream_closed.set()

    @property
    def fake(self) -> _FakeServer:
        return self.server  # type: ignore[return-value]

    def log_message(self, _format: str, *_args: object) -> None:
        return None

    def _send(self, status: int, body: bytes, content_type: str = "application/json") -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.fake.upstream_closed.set()

    def do_GET(self) -> None:  # noqa: N802
        if self.path != "/health":
            self._send(404, b"")
            return
        if self.fake.health_delay:
            time.sleep(self.fake.health_delay)
        self._send(self.fake.health_status, self.fake.health_body)

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/v1/chat/completions":
            self._send(404, b"")
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        with self.fake.requests_lock:
            self.fake.requests.append(
                {"body": body, "authorization": self.headers.get("Authorization")}
            )
        latest = str(body["messages"][-1]["content"])

        if "context-limit" in latest:
            self._send(
                400,
                json.dumps(
                    {"error": {"code": "context_length_exceeded", "message": "secret"}}
                ).encode(),
            )
            return
        if "overload" in latest:
            self._send(503, b'{"error":{"message":"private overload body"}}')
            return
        if "generic-http" in latest:
            self._send(418, b'{"error":{"message":"private upstream body"}}')
            return
        if "slow-read" in latest:
            time.sleep(0.2)
            self._send(200, _completion("late"))
            return
        if "trickle-body" in latest:
            self._trickle(_completion("late trickle"))
            return
        if body["stream"]:
            self._stream(latest)
            return
        if "malformed-json" in latest:
            self._send(200, b"not-json")
        elif "empty-choices" in latest:
            self._send(200, b'{"choices":[]}')
        elif "missing-message" in latest:
            self._send(200, b'{"choices":[{"finish_reason":"stop"}]}')
        elif "missing-content" in latest:
            self._send(200, b'{"choices":[{"message":{},"finish_reason":"stop"}]}')
        elif "empty-content" in latest:
            self._send(
                200, b'{"choices":[{"message":{"content":" "},"finish_reason":"stop"}]}'
            )
        elif "oversized" in latest:
            self._send(200, _completion("x" * 4096))
        elif "missing-usage" in latest:
            self._send(200, _completion("no usage", include_usage=False))
        elif "null-usage" in latest:
            self._send(200, _completion("null usage", usage=None))
        elif "missing-finish" in latest:
            self._send(200, _completion("missing finish", include_finish=False))
        elif "null-finish" in latest:
            self._send(200, _completion("null finish", finish=None))
        elif "unsupported-finish" in latest:
            self._send(200, _completion("unsupported finish", finish="content_filter"))
        elif "negative-usage" in latest:
            self._send(200, _completion("bad usage", usage=(-1, 3)))
        elif "string-usage" in latest:
            self._send(200, _completion("bad usage", usage=("7", 3)))
        elif "boolean-usage" in latest:
            self._send(200, _completion("bad usage", usage=(True, 3)))
        elif "zero-usage" in latest:
            self._send(200, _completion("zero usage", usage=(0, 0)))
        else:
            finish = "length" if "finish-length" in latest else "stop"
            self._send(200, _completion(f"reply:{latest}", finish=finish))

    def _stream(self, latest: str) -> None:
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        if "stream-empty" in latest:
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return
        if "stream-malformed" in latest:
            self.wfile.write(b"data: {bad json}\n\ndata: [DONE]\n\n")
            self.wfile.flush()
            return
        if "stream-premature" in latest:
            self.wfile.write(_frame("partial"))
            self.wfile.flush()
            return
        if "stream-oversized" in latest:
            self.wfile.write(_frame("x" * 4096))
            self.wfile.flush()
            return
        if "stream-cancel" in latest:
            self.wfile.write(_frame("first"))
            self.wfile.flush()
            self.fake.cancel_release.wait(timeout=2)
            block = _frame("x" * 65536)
            for _ in range(64):
                try:
                    self.wfile.write(block)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.fake.upstream_closed.set()
                    return
            return
        if "stream-deadline" in latest:
            for index in range(20):
                try:
                    self.wfile.write(_frame(f"tick-{index}"))
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.fake.upstream_closed.set()
                    return
                time.sleep(0.04)
            return
        if "stream-missing-finish" in latest:
            self.wfile.write(_frame("missing") + b"data: [DONE]\n\n")
            self.wfile.flush()
            return
        if "stream-null-usage" in latest:
            self.wfile.write(
                _frame("null", finish="stop")
                + b'data: {"choices":[],"usage":null}\n\n'
                + b"data: [DONE]\n\n"
            )
            self.wfile.flush()
            return
        if "stream-negative-usage" in latest:
            self.wfile.write(
                _frame("bad", finish="stop")
                + b'data: {"choices":[],"usage":{"prompt_tokens":-1,"completion_tokens":3}}\n\n'
                + b"data: [DONE]\n\n"
            )
            self.wfile.flush()
            return

        finish = "length" if "stream-length" in latest else "stop"
        first = _frame(f"one:{latest}")
        # Force a frame to cross writes, then deliver multiple frames in one write.
        midpoint = len(first) // 2
        self.wfile.write(first[:midpoint])
        self.wfile.flush()
        self.wfile.write(
            first[midpoint:]
            + b": keepalive\n\n"
            + _frame(":two", finish=finish)
            + b'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n'
            + b"data: [DONE]\n\n"
        )
        self.wfile.flush()

    def _trickle(self, body: bytes) -> None:
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Connection", "close")
        self.end_headers()
        for offset in range(0, len(body), 8):
            try:
                self.wfile.write(body[offset : offset + 8])
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.fake.upstream_closed.set()
                return
            time.sleep(0.04)


def _completion(
    content: str,
    *,
    finish: str | None = "stop",
    include_usage: bool = True,
    include_finish: bool = True,
    usage: tuple[Any, Any] | None = (7, 3),
) -> bytes:
    choice: dict[str, Any] = {"message": {"content": content}}
    if include_finish:
        choice["finish_reason"] = finish
    value: dict[str, Any] = {"choices": [choice]}
    if include_usage:
        value["usage"] = (
            None
            if usage is None
            else {"prompt_tokens": usage[0], "completion_tokens": usage[1]}
        )
    return json.dumps(value).encode()


def _frame(content: str, *, finish: str | None = None) -> bytes:
    return (
        "data: "
        + json.dumps(
            {"choices": [{"delta": {"content": content}, "finish_reason": finish}]}
        )
        + "\n\n"
    ).encode()


@pytest.fixture
def fake_server():
    server = _FakeServer()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.cancel_release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _settings(base_url: str, **changes: Any) -> Settings:
    values: dict[str, Any] = {
        "coding_backend": "llama_server",
        "coding_llama_base_url": base_url,
        "coding_llama_model": "configured-coder",
        "coding_llama_timeout_seconds": 5.0,
        "coding_llama_connect_timeout_seconds": 0.2,
    }
    values.update(changes)
    return replace(get_settings(), **values)


def _request(message: str, **changes: Any) -> CodingChatRequest:
    value: dict[str, Any] = {
        "model_alias": "coding_fast",
        "system": "Caller instructions",
        "messages": [
            {"role": "user", "content": "prior user"},
            {"role": "assistant", "content": "prior assistant"},
            {"role": "user", "content": message},
        ],
        "max_tokens": 123,
        "temperature": 0.3,
        "top_p": 0.8,
        "metadata": {"private_board_value": "must-not-forward"},
    }
    value.update(changes)
    return CodingChatRequest.model_validate(value)


def _events(chunks: list[str]) -> list[dict[str, Any]]:
    return [
        json.loads(block.strip()[len("data: ") :])
        for block in "".join(chunks).split("\n\n")
        if block.strip()
    ]


def test_backend_selection_defaults_to_same_inherited_mock() -> None:
    settings = get_settings()
    inherited = create_provider(settings)
    selected = create_coding_provider(settings, inherited)
    assert settings.coding_backend == "inherit"
    assert selected is inherited
    assert selected.name == "mock"


def test_inherited_openvino_selection_is_structurally_unchanged() -> None:
    settings = replace(get_settings(), provider="openvino")
    inherited = create_provider(settings)
    assert create_coding_provider(settings, inherited) is inherited
    assert inherited.name == "openvino"


def test_explicit_selection_only_changes_coding_routes(fake_server) -> None:
    server, base_url = fake_server
    os.environ["SCOUT_CODING_BACKEND"] = "llama_server"
    os.environ["SCOUT_CODING_LLAMA_BASE_URL"] = base_url
    get_provider.cache_clear()
    get_coding_provider.cache_clear()
    with TestClient(app) as client:
        coding = client.post(
            "/ai/coding/chat",
            json={"model_alias": "coding_fast", "messages": [{"role": "user", "content": "route"}]},
        )
        companion = client.post(
            "/analyze-transcript",
            json={"text": "synthetic transcript", "sensitivity": "S0"},
        )
    assert coding.status_code == 200
    assert coding.json()["content"][0]["text"] == "reply:route"
    assert companion.status_code == 200
    assert get_provider().name == "mock"
    assert len(server.requests) == 1


def test_unknown_backend_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCOUT_CODING_BACKEND", "auto")
    with pytest.raises(ValueError, match="SCOUT_CODING_BACKEND"):
        Settings.from_env()


@pytest.mark.parametrize(
    "url",
    [
        "https://127.0.0.1:8132",
        "http://example.com:8132",
        "http://192.168.1.10:8132",
        "http://0.0.0.0:8132",
        "http://user:pass@localhost:8132",
        "http://localhost:8132?x=1",
        "http://localhost:8132#x",
        "ftp://localhost:8132",
        "http://localhost:not-a-port",
        "http://localhost",
        "http://localhost:0",
    ],
)
def test_loopback_url_rejections(url: str) -> None:
    with pytest.raises(ValueError):
        validate_coding_llama_base_url(url)


def test_loopback_url_acceptance_and_reserved_default() -> None:
    assert validate_coding_llama_base_url("http://127.0.0.1:8132/") == DEFAULT_CODING_LLAMA_BASE_URL
    assert validate_coding_llama_base_url("http://localhost:8132") == "http://localhost:8132"


def test_http_client_disables_tls_verification_and_environment_routing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}

    class _CapturedClient:
        def __init__(self, **kwargs: Any) -> None:
            captured.update(kwargs)

    monkeypatch.setattr("app.providers.llama_server_coding.httpx.Client", _CapturedClient)
    _client(_settings(DEFAULT_CODING_LLAMA_BASE_URL))
    assert captured["verify"] is False
    assert captured["trust_env"] is False
    assert captured["follow_redirects"] is False


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("SCOUT_CODING_LLAMA_TIMEOUT_SECONDS", "0"),
        ("SCOUT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS", "-1"),
        ("SCOUT_CODING_LLAMA_MAX_RESPONSE_BYTES", "0"),
        ("SCOUT_CODING_LLAMA_CTX_SIZE", "0"),
        ("SCOUT_CODING_LLAMA_CTX_SIZE", "-1"),
        ("SCOUT_CODING_LLAMA_CTX_SIZE", "2047"),
        ("SCOUT_CODING_LLAMA_CTX_SIZE", "65537"),
        ("SCOUT_CODING_LLAMA_CTX_SIZE", "999999999"),
    ],
)
def test_invalid_bounds_rejected(monkeypatch: pytest.MonkeyPatch, name: str, value: str) -> None:
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match=name):
        Settings.from_env()


@pytest.mark.parametrize("value", ["not-a-number", "16384.5", ""])
def test_ctx_size_malformed_values_are_rejected(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    # Malformed (non-integer) input fails int() conversion itself, before
    # the explicit range check -- still a hard failure, never silently
    # coerced or defaulted.
    monkeypatch.setenv("SCOUT_CODING_LLAMA_CTX_SIZE", value)
    with pytest.raises(ValueError):
        Settings.from_env()


def test_ctx_size_defaults_to_32768(monkeypatch: pytest.MonkeyPatch) -> None:
    # 32768 is the qualified normal profile as of the 8K/16K/32K/64K
    # qualification ladder (see scripts/b70-agent/README.md); this default
    # must stay in sync with b70-agent.ps1's own -ContextSize default.
    monkeypatch.delenv("SCOUT_CODING_LLAMA_CTX_SIZE", raising=False)
    assert Settings.from_env().coding_llama_ctx_size == 32768


@pytest.mark.parametrize("ctx_size", ["2048", "8192", "16384", "32768", "65536"])
def test_ctx_size_explicit_value_is_used_exactly(
    monkeypatch: pytest.MonkeyPatch, ctx_size: str
) -> None:
    monkeypatch.setenv("SCOUT_CODING_LLAMA_CTX_SIZE", ctx_size)
    assert Settings.from_env().coding_llama_ctx_size == int(ctx_size)


def test_ctx_size_is_never_silently_clamped(monkeypatch: pytest.MonkeyPatch) -> None:
    # An out-of-range value must raise, not be coerced to the nearest bound.
    monkeypatch.setenv("SCOUT_CODING_LLAMA_CTX_SIZE", "999999999")
    with pytest.raises(ValueError, match="SCOUT_CODING_LLAMA_CTX_SIZE"):
        Settings.from_env()
    monkeypatch.setenv("SCOUT_CODING_LLAMA_CTX_SIZE", "1")
    with pytest.raises(ValueError, match="SCOUT_CODING_LLAMA_CTX_SIZE"):
        Settings.from_env()


def test_api_key_is_redacted_and_sent_only_as_header(fake_server) -> None:
    server, base_url = fake_server
    secret = "top-secret-key"
    settings = _settings(base_url, coding_llama_api_key=secret)
    assert secret not in repr(settings)
    LlamaServerCodingProvider(settings).coding_chat(_request("auth"))
    assert server.requests[0]["authorization"] == f"Bearer {secret}"
    assert secret not in json.dumps(server.requests[0]["body"])


def test_non_stream_translation_usage_and_stop(fake_server) -> None:
    server, base_url = fake_server
    result = LlamaServerCodingProvider(_settings(base_url)).coding_chat(_request("normal"))
    sent = server.requests[0]["body"]
    assert sent["model"] == "configured-coder"
    assert sent["stream"] is False
    assert sent["max_tokens"] == 123
    assert sent["temperature"] == 0.3
    assert sent["top_p"] == 0.8
    assert [item["role"] for item in sent["messages"]] == ["system", "user", "assistant", "user"]
    # The caller's system prompt is authoritative on this lane: forwarded
    # verbatim, with no gateway-authored persona layered in front of it.
    assert sent["messages"][0]["content"] == "Caller instructions"
    assert "concise local coding assistant" not in sent["messages"][0]["content"].lower()
    assert sent["messages"][-1]["content"] == "normal"
    serialized = json.dumps(sent)
    assert "private_board_value" not in serialized
    assert "tools" not in sent
    assert result.stop_reason == "end_turn"
    assert result.usage.input_tokens == 7
    assert result.usage.output_tokens == 3


def test_non_stream_length_and_missing_usage(fake_server) -> None:
    _, base_url = fake_server
    provider = LlamaServerCodingProvider(_settings(base_url))
    assert provider.coding_chat(_request("finish-length")).stop_reason == "max_tokens"
    missing = provider.coding_chat(_request("missing-usage"))
    assert missing.usage.input_tokens == missing.usage.output_tokens == 0
    null = provider.coding_chat(_request("null-usage"))
    assert null.usage.input_tokens == null.usage.output_tokens == 0
    zero = provider.coding_chat(_request("zero-usage"))
    assert zero.usage.input_tokens == zero.usage.output_tokens == 0


@pytest.mark.parametrize(
    "message",
    [
        "missing-finish",
        "null-finish",
        "unsupported-finish",
        "negative-usage",
        "string-usage",
        "boolean-usage",
    ],
)
def test_non_stream_rejects_invalid_completion_metadata(
    fake_server, message: str
) -> None:
    _, base_url = fake_server
    with pytest.raises(ProviderParseError):
        LlamaServerCodingProvider(_settings(base_url)).coding_chat(_request(message))


@pytest.mark.parametrize(
    "message",
    ["malformed-json", "empty-choices", "missing-message", "missing-content", "empty-content"],
)
def test_malformed_non_stream_responses(fake_server, message: str) -> None:
    _, base_url = fake_server
    with pytest.raises(ProviderParseError):
        LlamaServerCodingProvider(_settings(base_url)).coding_chat(_request(message))


def test_non_stream_oversize(fake_server) -> None:
    _, base_url = fake_server
    provider = LlamaServerCodingProvider(
        _settings(base_url, coding_llama_max_response_bytes=256)
    )
    with pytest.raises(ProviderParseError, match="size limit"):
        provider.coding_chat(_request("oversized"))


@pytest.mark.parametrize(
    ("message", "error", "match"),
    [
        ("context-limit", ProviderInputError, "context limit"),
        ("overload", ProviderNotReadyError, "overloaded"),
        ("generic-http", ProviderNotReadyError, "HTTP 418"),
    ],
)
def test_http_error_normalization(fake_server, message: str, error: type[Exception], match: str) -> None:
    server, base_url = fake_server
    with pytest.raises(error, match=match) as raised:
        LlamaServerCodingProvider(_settings(base_url)).coding_chat(_request(message))
    assert "private" not in str(raised.value)
    assert "secret" not in str(raised.value)
    assert len(server.requests) == 1


@pytest.mark.parametrize("ctx_size", [8192, 16384, 32768, 65536])
def test_context_limit_error_reports_the_configured_ctx_size(
    fake_server, ctx_size: int
) -> None:
    # The configured value in the error message must reflect whatever this
    # process was actually told (SCOUT_CODING_LLAMA_CTX_SIZE), not a
    # hardcoded 8192 -- this is what a human reading session evidence needs
    # to tell "the request genuinely exceeded a small context" apart from
    # "the launcher and gateway disagree about what llama-server was
    # started with".
    _, base_url = fake_server
    with pytest.raises(ProviderInputError, match=f"configured ctx-size: {ctx_size}"):
        LlamaServerCodingProvider(
            _settings(base_url, coding_llama_ctx_size=ctx_size)
        ).coding_chat(_request("context-limit"))


def test_connection_refused_has_no_retry_or_fallback() -> None:
    server = _FakeServer()
    base_url = f"http://127.0.0.1:{server.server_port}"
    server.server_close()
    provider = LlamaServerCodingProvider(_settings(base_url))
    with pytest.raises(ProviderNotReadyError, match="unavailable"):
        provider.coding_chat(_request("offline"))


def test_read_timeout(fake_server) -> None:
    _, base_url = fake_server
    provider = LlamaServerCodingProvider(
        _settings(
            base_url,
            coding_llama_timeout_seconds=0.05,
            coding_llama_connect_timeout_seconds=0.02,
        )
    )
    with pytest.raises(ProviderNotReadyError, match="timed out"):
        provider.coding_chat(_request("slow-read"))


def _live_deadline_threads() -> list[threading.Thread]:
    return [
        thread
        for thread in threading.enumerate()
        if thread.name == "coding-llama-deadline" and thread.is_alive()
    ]


def test_wall_clock_deadline_interrupts_trickled_body_and_recovers(fake_server) -> None:
    server, base_url = fake_server
    provider = LlamaServerCodingProvider(
        _settings(
            base_url,
            coding_llama_timeout_seconds=0.12,
            coding_llama_connect_timeout_seconds=0.05,
        )
    )
    started = time.monotonic()
    with pytest.raises(ProviderNotReadyError, match="timed out"):
        provider.coding_chat(_request("trickle-body"))
    assert time.monotonic() - started < 1.0
    assert server.upstream_closed.wait(timeout=2)
    assert _live_deadline_threads() == []
    recovered = provider.coding_chat(_request("recovered"))
    assert recovered.content[0].text == "reply:recovered"


def test_stream_fragmentation_multi_frame_usage_and_done(fake_server) -> None:
    server, base_url = fake_server
    events = _events(
        list(LlamaServerCodingProvider(_settings(base_url)).coding_chat_stream(_request("stream-ok")))
    )
    assert [event["type"] for event in events] == ["start", "delta", "delta", "done"]
    assert "".join(event["text"] for event in events if event["type"] == "delta") == "one:stream-ok:two"
    assert events[-1]["stop_reason"] == "end_turn"
    assert events[-1]["usage"] == {"input_tokens": 7, "output_tokens": 3}
    assert server.requests[0]["body"]["stream"] is True
    assert server.requests[0]["body"]["stream_options"] == {"include_usage": True}


def test_stream_length_finish_reason(fake_server) -> None:
    _, base_url = fake_server
    events = _events(list(LlamaServerCodingProvider(_settings(base_url)).coding_chat_stream(_request("stream-length"))))
    assert events[-1]["type"] == "done"
    assert events[-1]["stop_reason"] == "max_tokens"


def test_stream_null_usage_is_absent_metadata(fake_server) -> None:
    _, base_url = fake_server
    events = _events(
        list(
            LlamaServerCodingProvider(_settings(base_url)).coding_chat_stream(
                _request("stream-null-usage")
            )
        )
    )
    assert events[-1]["type"] == "done"
    assert events[-1]["usage"] == {"input_tokens": 0, "output_tokens": 0}


@pytest.mark.parametrize("message", ["stream-missing-finish", "stream-negative-usage"])
def test_stream_rejects_invalid_completion_metadata(fake_server, message: str) -> None:
    _, base_url = fake_server
    events = _events(
        list(
            LlamaServerCodingProvider(_settings(base_url)).coding_chat_stream(
                _request(message)
            )
        )
    )
    assert events[-1]["type"] == "error"
    assert not any(event["type"] == "done" for event in events)


def test_stream_wall_clock_deadline_closes_upstream_and_recovers(fake_server) -> None:
    server, base_url = fake_server
    provider = LlamaServerCodingProvider(
        _settings(
            base_url,
            coding_llama_timeout_seconds=0.12,
            coding_llama_connect_timeout_seconds=0.05,
        )
    )
    started = time.monotonic()
    events = _events(list(provider.coding_chat_stream(_request("stream-deadline"))))
    assert time.monotonic() - started < 1.0
    assert events[-1] == {
        "type": "error",
        "error_type": "api_error",
        "message": "coding llama-server request timed out",
    }
    assert not any(event["type"] == "done" for event in events)
    assert server.upstream_closed.wait(timeout=2)
    assert _live_deadline_threads() == []
    recovered = provider.coding_chat(_request("recovered"))
    assert recovered.content[0].text == "reply:recovered"


@pytest.mark.parametrize(
    "message",
    ["stream-malformed", "stream-premature", "stream-empty", "stream-oversized"],
)
def test_stream_failures_never_emit_done(fake_server, message: str) -> None:
    _, base_url = fake_server
    settings = _settings(
        base_url,
        coding_llama_max_response_bytes=256 if message == "stream-oversized" else 2 * 1024 * 1024,
    )
    events = _events(list(LlamaServerCodingProvider(settings).coding_chat_stream(_request(message))))
    assert events[-1]["type"] == "error"
    assert not any(event["type"] == "done" for event in events)


def test_stream_upstream_http_failure_is_safe(fake_server) -> None:
    _, base_url = fake_server
    events = _events(list(LlamaServerCodingProvider(_settings(base_url)).coding_chat_stream(_request("overload"))))
    assert events == [{"type": "error", "error_type": "api_error", "message": "coding llama-server is overloaded"}]


def test_cancellation_closes_upstream_and_next_request_recovers(fake_server) -> None:
    server, base_url = fake_server
    provider = LlamaServerCodingProvider(_settings(base_url))
    stream = provider.coding_chat_stream(_request("stream-cancel"))
    assert json.loads(next(stream)[len("data: ") :])["type"] == "start"
    assert json.loads(next(stream)[len("data: ") :])["type"] == "delta"
    stream.close()
    server.cancel_release.set()
    assert server.upstream_closed.wait(timeout=2)
    recovered = provider.coding_chat(_request("recovered"))
    assert recovered.content[0].text == "reply:recovered"


def test_concurrent_requests_are_isolated(fake_server) -> None:
    _, base_url = fake_server
    provider = LlamaServerCodingProvider(_settings(base_url))
    sentinels = ["sentinel-alpha", "sentinel-beta"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda item: provider.coding_chat(_request(item)), sentinels))
    texts = [result.content[0].text for result in results]
    assert texts == ["reply:sentinel-alpha", "reply:sentinel-beta"]
    assert "sentinel-beta" not in texts[0]
    assert "sentinel-alpha" not in texts[1]


def test_tools_fail_before_external_request(fake_server) -> None:
    server, base_url = fake_server
    request = _request(
        "tool",
        tools=[{"name": "read_file", "input_schema": {"type": "object"}}],
    )
    with pytest.raises(ProviderInputError, match="not supported"):
        LlamaServerCodingProvider(_settings(base_url)).coding_chat(request)
    assert server.requests == []


def test_health_ready_unhealthy_and_inherit_no_probe(fake_server) -> None:
    server, base_url = fake_server
    provider = LlamaServerCodingProvider(_settings(base_url))
    assert provider.health().state == "ready"
    server.health_status = 500
    unhealthy = provider.health()
    assert unhealthy.state == "unhealthy"
    assert unhealthy.ready is False

    inherited = create_provider(get_settings())
    selected = create_coding_provider(get_settings(), inherited)
    assert selected is inherited


@pytest.mark.parametrize(
    "body",
    [
        b"not-json",
        b"[]",
        b'{}',
        b'{"status":null}',
        b'{"status":true}',
        b'{"status":"ready"}',
    ],
)
def test_health_requires_small_json_object_with_exact_ok_status(
    fake_server, body: bytes
) -> None:
    server, base_url = fake_server
    server.health_body = body
    health = LlamaServerCodingProvider(_settings(base_url)).health()
    assert health.ready is False
    assert health.state == "unhealthy"


def test_health_rejects_oversized_body(fake_server) -> None:
    server, base_url = fake_server
    server.health_body = b'{' + b'"padding":"' + (
        b"x" * CODING_LLAMA_HEALTH_MAX_RESPONSE_BYTES
    ) + b'"}'
    health = LlamaServerCodingProvider(_settings(base_url)).health()
    assert health.ready is False
    assert health.state == "unhealthy"
    assert "size limit" in (health.message or "")


def test_health_wall_clock_deadline_and_recovery(fake_server) -> None:
    server, base_url = fake_server
    server.health_delay = 0.2
    provider = LlamaServerCodingProvider(
        _settings(
            base_url,
            coding_llama_timeout_seconds=0.05,
            coding_llama_connect_timeout_seconds=0.02,
        )
    )
    started = time.monotonic()
    health = provider.health()
    assert time.monotonic() - started < 1.0
    assert health.ready is False
    assert health.state == "offline"
    assert _live_deadline_threads() == []
    server.health_delay = 0.0
    assert provider.health().state == "ready"


def test_health_route_keeps_companion_ready_when_coding_is_offline() -> None:
    server = _FakeServer()
    base_url = f"http://127.0.0.1:{server.server_port}"
    server.server_close()
    os.environ["SCOUT_CODING_BACKEND"] = "llama_server"
    os.environ["SCOUT_CODING_LLAMA_BASE_URL"] = base_url
    os.environ["SCOUT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS"] = "0.05"
    get_provider.cache_clear()
    get_coding_provider.cache_clear()
    with TestClient(app) as client:
        response = client.get("/health")
        coding = client.post(
            "/ai/coding/chat",
            json={
                "model_alias": "coding_fast",
                "messages": [{"role": "user", "content": "must fail closed"}],
            },
        )
    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "mock"
    assert body["provider_ready"] is True
    assert body["coding"]["backend"] == "llama_server"
    assert body["coding"]["ready"] is False
    assert body["coding"]["state"] == "offline"
    assert "api_key" not in json.dumps(body).lower()
    assert coding.status_code == 503
    assert "CODING_MOCK_OK" not in coding.text


def test_logs_exclude_prompt_response_and_api_key(fake_server, caplog) -> None:
    _, base_url = fake_server
    prompt = "private-prompt-sentinel"
    secret = "private-api-key-sentinel"
    provider = LlamaServerCodingProvider(
        _settings(base_url, coding_llama_api_key=secret)
    )
    provider.coding_chat(_request(prompt))
    rendered = caplog.text
    assert prompt not in rendered
    assert f"reply:{prompt}" not in rendered
    assert secret not in rendered
