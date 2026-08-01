"""Text-only coding provider for an externally managed loopback llama-server."""

from __future__ import annotations

import codecs
import json
import logging
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterable, Iterator
from typing import Any

import httpx

from app.coding_chat import (
    _tools_requested,
    build_coding_history,
    resolve_coding_generation,
    validate_coding_request,
)
from app.coding_models import (
    CodingChatRequest,
    CodingChatResponse,
    CodingTextBlock,
    CodingUsage,
)
from app.coding_stream import _sse
from app.config import Settings
from app.models import CodingBackendHealth
from app.providers.base import (
    ProviderInputError,
    ProviderNotReadyError,
    ProviderParseError,
)

logger = logging.getLogger(__name__)

LLAMA_SERVER_TOOLS_NOT_SUPPORTED = (
    "Coding tools are not supported by the llama-server coding backend"
)
_SSE_BOUNDARY_RE = re.compile(r"\r?\n\r?\n")
CODING_LLAMA_HEALTH_MAX_RESPONSE_BYTES = 4096


class _ResponseTooLargeError(Exception):
    pass


class _WallClockDeadline:
    """Actively close the current HTTP resource when a request budget expires."""

    def __init__(self, seconds: float) -> None:
        self._seconds = seconds
        self._expired = threading.Event()
        self._lock = threading.Lock()
        self._closer: Callable[[], None] | None = None
        self._timer: threading.Timer | None = None

    @property
    def expired(self) -> bool:
        return self._expired.is_set()

    def __enter__(self) -> _WallClockDeadline:
        self._timer = threading.Timer(self._seconds, self._expire)
        self._timer.name = "coding-llama-deadline"
        self._timer.daemon = True
        self._timer.start()
        return self

    def __exit__(self, *_exc_info: object) -> None:
        timer = self._timer
        if timer is not None:
            timer.cancel()
            if threading.current_thread() is not timer:
                timer.join()
        with self._lock:
            self._closer = None

    def set_closer(self, closer: Callable[[], None]) -> None:
        close_now = False
        with self._lock:
            if self._expired.is_set():
                close_now = True
            else:
                self._closer = closer
        if close_now:
            self._safe_close(closer)

    def check(self) -> None:
        if self._expired.is_set():
            raise ProviderNotReadyError("coding llama-server request timed out")

    def _expire(self) -> None:
        closer: Callable[[], None] | None
        with self._lock:
            if self._expired.is_set():
                return
            self._expired.set()
            closer = self._closer
        if closer is not None:
            self._safe_close(closer)

    @staticmethod
    def _safe_close(closer: Callable[[], None]) -> None:
        try:
            closer()
        except Exception:
            pass


def _new_response_id() -> str:
    return f"coding_{uuid.uuid4().hex[:20]}"


def _timeout(settings: Settings, *, health: bool = False) -> httpx.Timeout:
    total = min(settings.coding_llama_timeout_seconds, 2.0) if health else (
        settings.coding_llama_timeout_seconds
    )
    connect = min(settings.coding_llama_connect_timeout_seconds, total)
    return httpx.Timeout(
        connect=connect,
        read=total,
        write=connect,
        pool=connect,
    )


def _headers(settings: Settings) -> dict[str, str]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if settings.coding_llama_api_key:
        headers["Authorization"] = f"Bearer {settings.coding_llama_api_key}"
    return headers


def _client(settings: Settings, *, health: bool = False) -> httpx.Client:
    # trust_env=False prevents proxy environment variables from redirecting a
    # syntactically validated loopback request.
    return httpx.Client(
        timeout=_timeout(settings, health=health),
        follow_redirects=False,
        trust_env=False,
        verify=False,
    )


def _close_response_and_client(
    response: httpx.Response, client: httpx.Client
) -> None:
    try:
        response.close()
    finally:
        client.close()


def _read_limited(
    response: httpx.Response, limit: int, deadline: _WallClockDeadline
) -> bytes:
    body = bytearray()
    for chunk in response.iter_bytes():
        deadline.check()
        body.extend(chunk)
        if len(body) > limit:
            raise _ResponseTooLargeError
    deadline.check()
    return bytes(body)


def _is_context_limit(status: int, body: bytes) -> bool:
    if status == 413:
        return True
    if status != 400:
        return False
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(parsed, dict):
        return False
    error = parsed.get("error")
    if not isinstance(error, dict):
        return False
    safe_marker = " ".join(
        str(error.get(key, "")) for key in ("type", "code", "message")
    ).lower()
    return "context" in safe_marker and any(
        word in safe_marker for word in ("limit", "length", "window", "exceed")
    )


def _raise_for_status(
    response: httpx.Response,
    *,
    settings: Settings,
    deadline: _WallClockDeadline,
) -> None:
    status = response.status_code
    if 200 <= status < 300:
        return
    body = _read_limited(response, settings.coding_llama_max_response_bytes, deadline)
    if _is_context_limit(status, body):
        raise ProviderInputError("coding request exceeds llama-server context limit")
    if status in (429, 503):
        raise ProviderNotReadyError("coding llama-server is overloaded")
    if status in (401, 403):
        raise ProviderNotReadyError("coding llama-server authentication failed")
    raise ProviderNotReadyError(f"coding llama-server request failed (HTTP {status})")


def _parse_usage(value: Any) -> CodingUsage:
    if value is None:
        return CodingUsage()
    if not isinstance(value, dict):
        raise ProviderParseError("llama-server returned malformed usage metadata")
    input_tokens = value.get("prompt_tokens")
    output_tokens = value.get("completion_tokens")
    for count in (input_tokens, output_tokens):
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise ProviderParseError("llama-server returned malformed usage metadata")
    return CodingUsage(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
    )


def _stop_reason(value: Any) -> str:
    if value == "stop":
        return "end_turn"
    if value == "length":
        return "max_tokens"
    raise ProviderParseError("llama-server returned an unsupported completion reason")


def _parse_non_stream(body: bytes, request: CodingChatRequest) -> CodingChatResponse:
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProviderParseError("llama-server returned malformed coding JSON") from exc
    if not isinstance(parsed, dict):
        raise ProviderParseError("llama-server coding response must be an object")
    choices = parsed.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ProviderParseError("llama-server coding response has no choices")
    first = choices[0]
    if not isinstance(first, dict):
        raise ProviderParseError("llama-server coding choice is malformed")
    message = first.get("message")
    if not isinstance(message, dict):
        raise ProviderParseError("llama-server coding message is missing")
    content = message.get("content")
    if not isinstance(content, str):
        raise ProviderParseError("llama-server coding text content is missing")
    if not content.strip():
        raise ProviderParseError("llama-server returned empty coding output")
    return CodingChatResponse(
        id=_new_response_id(),
        model_alias=request.model_alias,
        content=[CodingTextBlock(text=content)],
        stop_reason=_stop_reason(first.get("finish_reason")),
        usage=_parse_usage(parsed.get("usage")),
    )


def _sse_data_frames(chunks: Iterable[bytes], *, max_bytes: int) -> Iterator[str]:
    decoder = codecs.getincrementaldecoder("utf-8")()
    buffer = ""
    consumed = 0
    for chunk in chunks:
        consumed += len(chunk)
        if consumed > max_bytes:
            raise _ResponseTooLargeError
        try:
            buffer += decoder.decode(chunk)
        except UnicodeDecodeError as exc:
            raise ProviderParseError("llama-server returned malformed SSE encoding") from exc
        while match := _SSE_BOUNDARY_RE.search(buffer):
            block = buffer[: match.start()]
            buffer = buffer[match.end() :]
            data_lines: list[str] = []
            for line in block.splitlines():
                if not line or line.startswith(":"):
                    continue
                if line == "data":
                    data_lines.append("")
                elif line.startswith("data:"):
                    value = line[5:]
                    data_lines.append(value[1:] if value.startswith(" ") else value)
                elif not line.startswith(("event:", "id:", "retry:")):
                    raise ProviderParseError("llama-server returned malformed SSE")
            if data_lines:
                yield "\n".join(data_lines)
    try:
        buffer += decoder.decode(b"", final=True)
    except UnicodeDecodeError as exc:
        raise ProviderParseError("llama-server returned malformed SSE encoding") from exc
    if buffer.strip():
        raise ProviderParseError("llama-server coding stream ended mid-frame")


def _payload(request: CodingChatRequest, settings: Settings, *, stream: bool) -> dict[str, Any]:
    validate_coding_request(request)
    if _tools_requested(request):
        raise ProviderInputError(LLAMA_SERVER_TOOLS_NOT_SUPPORTED)
    system, history, latest = build_coding_history(request)
    generation = resolve_coding_generation(
        request,
        settings=settings,
        config_supports_top_p=True,
    )
    messages = [{"role": "system", "content": system}]
    messages.extend(
        {"role": turn.role.value, "content": turn.content} for turn in history
    )
    messages.append({"role": "user", "content": latest})
    payload: dict[str, Any] = {
        "model": settings.coding_llama_model,
        "messages": messages,
        "stream": stream,
        "max_tokens": generation["max_new_tokens"],
        "temperature": generation["temperature"],
    }
    if "top_p" in generation:
        payload["top_p"] = generation["top_p"]
    if stream:
        payload["stream_options"] = {"include_usage": True}
    return payload


class LlamaServerCodingProvider:
    """Existing coding provider protocols backed by OpenAI-compatible HTTP."""

    name = "llama_server"

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._chat_url = f"{settings.coding_llama_base_url}/v1/chat/completions"
        self._health_url = f"{settings.coding_llama_base_url}/health"

    def health(self) -> CodingBackendHealth:
        deadline = _WallClockDeadline(
            min(self._settings.coding_llama_timeout_seconds, 2.0)
        )
        try:
            with deadline:
                with _client(self._settings, health=True) as client:
                    deadline.set_closer(client.close)
                    deadline.check()
                    with client.stream(
                        "GET", self._health_url, headers=_headers(self._settings)
                    ) as response:
                        deadline.set_closer(
                            lambda: _close_response_and_client(response, client)
                        )
                        deadline.check()
                        if not 200 <= response.status_code < 300:
                            return CodingBackendHealth(
                                backend="llama_server",
                                model_alias=self._settings.coding_llama_model,
                                endpoint=self._settings.coding_llama_base_url,
                                ready=False,
                                state="unhealthy",
                                message=(
                                    "llama-server health probe failed "
                                    f"(HTTP {response.status_code})"
                                ),
                            )
                        body = _read_limited(
                            response,
                            CODING_LLAMA_HEALTH_MAX_RESPONSE_BYTES,
                            deadline,
                        )
            try:
                parsed = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            if isinstance(parsed, dict) and parsed.get("status") == "ok":
                return CodingBackendHealth(
                    backend="llama_server",
                    model_alias=self._settings.coding_llama_model,
                    endpoint=self._settings.coding_llama_base_url,
                    ready=True,
                    state="ready",
                )
            return CodingBackendHealth(
                backend="llama_server",
                model_alias=self._settings.coding_llama_model,
                endpoint=self._settings.coding_llama_base_url,
                ready=False,
                state="unhealthy",
                message="llama-server health probe returned an invalid body",
            )
        except _ResponseTooLargeError:
            return CodingBackendHealth(
                backend="llama_server",
                model_alias=self._settings.coding_llama_model,
                endpoint=self._settings.coding_llama_base_url,
                ready=False,
                state="unhealthy",
                message="llama-server health probe exceeded size limit",
            )
        except ProviderNotReadyError:
            return CodingBackendHealth(
                backend="llama_server",
                model_alias=self._settings.coding_llama_model,
                endpoint=self._settings.coding_llama_base_url,
                ready=False,
                state="offline",
                message="llama-server is offline or timed out",
            )
        except (httpx.ConnectError, httpx.TimeoutException):
            return CodingBackendHealth(
                backend="llama_server",
                model_alias=self._settings.coding_llama_model,
                endpoint=self._settings.coding_llama_base_url,
                ready=False,
                state="offline",
                message="llama-server is offline or timed out",
            )
        except httpx.HTTPError:
            return CodingBackendHealth(
                backend="llama_server",
                model_alias=self._settings.coding_llama_model,
                endpoint=self._settings.coding_llama_base_url,
                ready=False,
                state="offline" if deadline.expired else "unhealthy",
                message=(
                    "llama-server is offline or timed out"
                    if deadline.expired
                    else "llama-server health probe failed"
                ),
            )

    def coding_chat(self, request: CodingChatRequest) -> CodingChatResponse:
        payload = _payload(request, self._settings, stream=False)
        started = time.monotonic()
        deadline = _WallClockDeadline(self._settings.coding_llama_timeout_seconds)
        try:
            with deadline:
                with _client(self._settings) as client:
                    deadline.set_closer(client.close)
                    deadline.check()
                    with client.stream(
                        "POST",
                        self._chat_url,
                        json=payload,
                        headers=_headers(self._settings),
                    ) as response:
                        deadline.set_closer(
                            lambda: _close_response_and_client(response, client)
                        )
                        deadline.check()
                        _raise_for_status(
                            response, settings=self._settings, deadline=deadline
                        )
                        body = _read_limited(
                            response,
                            self._settings.coding_llama_max_response_bytes,
                            deadline,
                        )
            result = _parse_non_stream(body, request)
        except _ResponseTooLargeError as exc:
            raise ProviderParseError("llama-server coding response exceeded size limit") from exc
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            if deadline.expired:
                raise ProviderNotReadyError(
                    "coding llama-server request timed out"
                ) from exc
            raise ProviderNotReadyError("coding llama-server is unavailable") from exc
        except httpx.TimeoutException as exc:
            raise ProviderNotReadyError("coding llama-server request timed out") from exc
        except httpx.HTTPError as exc:
            if deadline.expired:
                raise ProviderNotReadyError(
                    "coding llama-server request timed out"
                ) from exc
            raise ProviderNotReadyError("coding llama-server request failed") from exc
        logger.info(
            "coding_llama_complete stream=false elapsed_ms=%d reason=%s output_tokens=%d",
            int((time.monotonic() - started) * 1000),
            result.stop_reason,
            result.usage.output_tokens,
        )
        return result

    def coding_chat_stream(self, request: CodingChatRequest) -> Iterator[str]:
        try:
            yield from self._coding_chat_stream(request)
        except GeneratorExit:
            logger.info("coding_llama_complete stream=true cancelled=true")
            raise
        except ProviderInputError as exc:
            yield _sse(
                {"type": "error", "error_type": "invalid_request", "message": exc.message}
            )
        except ProviderNotReadyError as exc:
            yield _sse(
                {"type": "error", "error_type": "api_error", "message": exc.message}
            )
        except ProviderParseError:
            yield _sse(
                {
                    "type": "error",
                    "error_type": "api_error",
                    "message": "llama-server returned a malformed coding stream",
                }
            )
        except _ResponseTooLargeError:
            yield _sse(
                {
                    "type": "error",
                    "error_type": "api_error",
                    "message": "llama-server coding stream exceeded size limit",
                }
            )
        except (httpx.ConnectError, httpx.ConnectTimeout):
            yield _sse(
                {
                    "type": "error",
                    "error_type": "api_error",
                    "message": "coding llama-server is unavailable",
                }
            )
        except httpx.TimeoutException:
            yield _sse(
                {
                    "type": "error",
                    "error_type": "api_error",
                    "message": "coding llama-server request timed out",
                }
            )
        except httpx.HTTPError:
            yield _sse(
                {
                    "type": "error",
                    "error_type": "api_error",
                    "message": "coding llama-server request failed",
                }
            )

    def _coding_chat_stream(self, request: CodingChatRequest) -> Iterator[str]:
        payload = _payload(request, self._settings, stream=True)
        started = time.monotonic()
        deadline = _WallClockDeadline(self._settings.coding_llama_timeout_seconds)
        try:
            with deadline:
                with _client(self._settings) as client:
                    deadline.set_closer(client.close)
                    deadline.check()
                    with client.stream(
                        "POST",
                        self._chat_url,
                        json=payload,
                        headers=_headers(self._settings),
                    ) as response:
                        deadline.set_closer(
                            lambda: _close_response_and_client(response, client)
                        )
                        deadline.check()
                        _raise_for_status(
                            response, settings=self._settings, deadline=deadline
                        )
                        yield _sse(
                            {
                                "type": "start",
                                "id": _new_response_id(),
                                "model_alias": request.model_alias,
                            }
                        )
                        parts: list[str] = []
                        usage = CodingUsage()
                        finish_reason: Any = None
                        saw_done = False
                        for data in _sse_data_frames(
                            response.iter_bytes(),
                            max_bytes=self._settings.coding_llama_max_response_bytes,
                        ):
                            deadline.check()
                            if data.strip() == "[DONE]":
                                saw_done = True
                                break
                            try:
                                frame = json.loads(data)
                            except json.JSONDecodeError as exc:
                                raise ProviderParseError(
                                    "llama-server returned malformed SSE JSON"
                                ) from exc
                            if not isinstance(frame, dict):
                                raise ProviderParseError(
                                    "llama-server SSE frame must be an object"
                                )
                            if "usage" in frame and frame.get("usage") is not None:
                                usage = _parse_usage(frame.get("usage"))
                            choices = frame.get("choices")
                            if choices == []:
                                continue
                            if not isinstance(choices, list) or not choices:
                                raise ProviderParseError(
                                    "llama-server SSE frame has no choices"
                                )
                            choice = choices[0]
                            if not isinstance(choice, dict):
                                raise ProviderParseError(
                                    "llama-server SSE choice is malformed"
                                )
                            delta = choice.get("delta")
                            if not isinstance(delta, dict):
                                raise ProviderParseError(
                                    "llama-server SSE delta is malformed"
                                )
                            content = delta.get("content")
                            if content is not None and not isinstance(content, str):
                                raise ProviderParseError(
                                    "llama-server SSE content is not text"
                                )
                            if content:
                                parts.append(content)
                                yield _sse({"type": "delta", "text": content})
                            if choice.get("finish_reason") is not None:
                                finish_reason = choice["finish_reason"]
                        deadline.check()
                        if not saw_done:
                            raise ProviderParseError(
                                "llama-server coding stream ended unexpectedly"
                            )
                        if not "".join(parts).strip():
                            raise ProviderParseError(
                                "llama-server returned empty coding output"
                            )
                        normalized_reason = _stop_reason(finish_reason)
        except httpx.HTTPError as exc:
            if deadline.expired:
                raise ProviderNotReadyError(
                    "coding llama-server request timed out"
                ) from exc
            raise
        # Close the upstream response/client before exposing terminal success.
        yield _sse(
            {
                "type": "done",
                "stop_reason": normalized_reason,
                "usage": usage.model_dump(),
            }
        )
        logger.info(
            "coding_llama_complete stream=true elapsed_ms=%d reason=%s output_tokens=%d",
            int((time.monotonic() - started) * 1000),
            normalized_reason,
            usage.output_tokens,
        )
