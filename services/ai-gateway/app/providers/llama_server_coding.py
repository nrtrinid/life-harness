"""Coding provider for an externally managed loopback llama-server."""

from __future__ import annotations

import codecs
import json
import logging
import os
import re
import sys
import threading
import time
import uuid
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path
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
    CodingMessage,
    CodingTextBlock,
    CodingUsage,
)
from app.coding_semantic import CodingToolUseResult, finalize_semantic_result
from app.coding_stream import _sse
from app.coding_tools_schema import validate_input_against_schema
from app.coding_write_tool import WriteRejected, create_file_create_only
from app.config import Settings
from app.models import CodingBackendHealth
from app.prompt_loader import build_coding_system_prompt
from app.providers.base import (
    ProviderInputError,
    ProviderNotReadyError,
    ProviderParseError,
)

logger = logging.getLogger(__name__)

LLAMA_SERVER_TOOLS_NOT_SUPPORTED = (
    "Coding tools are not supported by the llama-server coding backend"
)
LIVE_TOOL_ALLOWLIST = frozenset({"Read", "Edit"})
APPROVED_TEST_TOOL_NAME = "Bash"
WRITE_TOOL_NAME = "Write"
LLAMA_SERVER_TOOL_STREAM_NOT_SUPPORTED = (
    "llama-server coding tools use buffered non-streaming generation"
)
FINAL_ANSWER_DIRECTIVE = (
    "The local coding tool-turn budget is exhausted. Answer now using the "
    "available tool results. Do not request another tool."
)
SINGLE_TOOL_CALL_DIRECTIVE = (
    "When using a tool, return exactly one native tool call. Brief assistant "
    "narration may accompany it, but never encode a tool call in prose."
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
        raise ProviderInputError(
            "coding request exceeds llama-server context limit "
            f"(configured ctx-size: {settings.coding_llama_ctx_size})"
        )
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


def _completed_tool_rounds(messages: list[CodingMessage]) -> int:
    rounds = 0
    for message in messages:
        if message.role != "assistant" or isinstance(message.content, str):
            continue
        rounds += sum(block.type == "tool_use" for block in message.content)
    return rounds


def _prior_tool_ids(messages: list[CodingMessage]) -> set[str]:
    ids: set[str] = set()
    for message in messages:
        if message.role != "assistant" or isinstance(message.content, str):
            continue
        for block in message.content:
            if block.type == "tool_use":
                ids.add(block.id)
    return ids


def _effective_tool_allowlist(settings: Settings) -> frozenset[str]:
    """Read/Edit are always allowed. Bash and Write join only when this
    process-local session is configured to enforce their respective safety
    boundaries.

    Both the approved test command and the worktree root are process-local
    Settings, loaded once from the environment at launch by the session's own
    ai-gateway process. No request field can add, change, or widen either.
    Write is gated on ``coding_worktree_root`` specifically because that is
    the value this process needs to enforce create-only, worktree-confined
    writes (see ``app.coding_write_tool``); without it, this process cannot
    validate a Write call at all, so it must not offer the capability.
    """
    allowlist = LIVE_TOOL_ALLOWLIST
    if settings.coding_approved_test_command:
        allowlist = allowlist | {APPROVED_TEST_TOOL_NAME}
    if settings.coding_worktree_root:
        allowlist = allowlist | {WRITE_TOOL_NAME}
    return allowlist


def _completed_test_invocations(messages: list[CodingMessage]) -> int:
    count = 0
    for message in messages:
        if message.role != "assistant" or isinstance(message.content, str):
            continue
        for block in message.content:
            if block.type == "tool_use" and block.name == APPROVED_TEST_TOOL_NAME:
                count += 1
    return count


APPROVED_TEST_REQUEST_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "additionalProperties": False,
}


def _approved_test_request_check(arguments: Any) -> tuple[bool, str]:
    """Validate the model-facing approved-test request.

    Empty arguments are an intentional capability request, not an incomplete
    Bash command. The trusted command is injected below from process-local
    Settings, so model output can never alter executable text.
    """
    if not isinstance(arguments, dict):
        return False, "approved-test arguments must be an object"
    if arguments:
        return False, "approved-test requests must use empty arguments"
    return True, "ok"


def _shell_transport_command(approved: str) -> str:
    """Wrap the approved command so it survives Claude Code's Bash tool.

    Claude Code executes the `command` string via a POSIX-style bash on
    Windows (observed: Git for Windows' bash.exe), which parses it as shell
    syntax. An unquoted Windows path such as ``C:\\Users\\nicki\\...``
    is corrupted by bash's own backslash-escape handling before the
    executable is ever reached, independent of anything ai-gateway does.

    Rather than rewrite the approved command's own syntax (lossy: it would
    have to guess which whitespace-separated tokens are paths, and could not
    safely handle already-quoted arguments), delegate the entire, byte-for-
    byte untouched command to native cmd.exe, which parses backslash paths
    correctly. The command is passed to cmd.exe as a single POSIX-single-
    quoted argument, which bash reproduces literally (single quotes disable
    all escape processing), and cmd.exe then parses with its own rules.

    ``//c`` (doubled leading slash) is required, not ``/c``: Git Bash/MSYS
    auto-converts a bare ``/c``-shaped argument into a Windows path (its
    POSIX-path-conversion heuristic) before exec'ing a native binary, which
    silently turns the switch into a garbage argument. The doubled slash is
    MSYS's own documented escape to suppress that conversion. Verified
    directly against the actual bash.exe/cmd.exe on the target host.

    Embedded single quotes in the approved command (if any) are escaped with
    the standard POSIX idiom (close the quote, emit an escaped quote, reopen
    it) so they still reach cmd.exe as literal characters.
    """
    escaped = approved.replace("'", "'\\''")
    return f"cmd.exe //c '{escaped}'"


def _injected_approved_test_check(arguments: Any, settings: Settings) -> tuple[bool, str]:
    """Validate the gateway-injected Bash input stored in a transcript."""
    approved = settings.coding_approved_test_command
    if not approved:
        return False, "the Bash tool is not configured for this session"
    if not isinstance(arguments, dict):
        return False, "Bash arguments must be an object"
    if arguments != {"command": _shell_transport_command(approved)}:
        return False, "Bash transcript input does not match the injected approved test command"
    return True, "ok"


def _tool_result_text(content: Any, *, is_error: bool | None) -> str:
    if isinstance(content, str):
        text = content
    else:
        try:
            text = json.dumps(content, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError) as exc:
            raise ProviderInputError("tool_result content is not JSON-serializable") from exc
    if is_error:
        return f"Tool error:\n{text}"
    return text


def _tool_aware_messages(
    request: CodingChatRequest, *, system: str
) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = [{"role": "system", "content": system}]
    for message in request.messages:
        if isinstance(message.content, str):
            messages.append({"role": message.role, "content": message.content})
            continue

        if message.role == "assistant":
            text_parts: list[str] = []
            tool_calls: list[dict[str, Any]] = []
            for block in message.content:
                if block.type == "text":
                    text_parts.append(block.text)
                elif block.type == "tool_use":
                    tool_calls.append(
                        {
                            "id": block.id,
                            "type": "function",
                            "function": {
                                "name": block.name,
                                "arguments": json.dumps(
                                    {} if block.name == APPROVED_TEST_TOOL_NAME else block.input,
                                    ensure_ascii=False,
                                    separators=(",", ":"),
                                ),
                            },
                        }
                    )
            turn: dict[str, Any] = {
                "role": "assistant",
                "content": "".join(text_parts),
            }
            if tool_calls:
                turn["tool_calls"] = tool_calls
            messages.append(turn)
            continue

        text_parts = []
        tool_results: list[dict[str, Any]] = []
        for block in message.content:
            if block.type == "text":
                text_parts.append(block.text)
            elif block.type == "tool_result":
                tool_results.append(
                    {
                        "role": "tool",
                        "tool_call_id": block.tool_use_id,
                        "content": _tool_result_text(
                            block.content, is_error=block.is_error
                        ),
                    }
                )
        messages.extend(tool_results)
        if text_parts:
            messages.append({"role": "user", "content": "".join(text_parts)})
    return messages


def _tool_schemas(request: CodingChatRequest) -> dict[str, dict[str, Any]]:
    return {
        tool.name: tool.input_schema or {"type": "object"}
        for tool in (request.tools or [])
    }


def _validate_tool_history(
    messages: list[CodingMessage],
    schemas: dict[str, dict[str, Any]],
    settings: Settings,
) -> None:
    allowlist = _effective_tool_allowlist(settings)
    for message in messages:
        if message.role != "assistant" or isinstance(message.content, str):
            continue
        for block in message.content:
            if block.type != "tool_use":
                continue
            if block.name not in schemas or block.name not in allowlist:
                raise ProviderInputError(
                    f"coding transcript contains unknown tool name: {block.name!r}"
                )
            validate_input_against_schema(
                block.input,
                schemas[block.name],
                tool_name=block.name,
            )
            if block.name == APPROVED_TEST_TOOL_NAME:
                ok, reason = _injected_approved_test_check(block.input, settings)
                if not ok:
                    raise ProviderInputError(
                        f"coding transcript contains an invalid Bash call: {reason}"
                    )


def _log_write_evidence(message: str, settings: Settings) -> None:
    """Record one line of controller-observed Write evidence.

    Deliberately not a bare ``print``/``logging`` call relying on this
    process's own stdout or stderr reaching session evidence: a live
    launcher run proved that path unreliable (this process's stdout is
    redirected to a session evidence file via a Windows ``Start-Process
    -RedirectStandardOutput`` launch, which was observed, directly, to
    silently drop output written moments before the parent process exits --
    a pre-existing characteristic of that launch mechanism, not something
    this module's logging choices can route around). Writing straight to a
    file path the launcher itself owns and already places inside the same
    session evidence directory (``SCOUT_CODING_WRITE_EVIDENCE_LOG``, process-
    local Settings, never from a request field) sidesteps that dependency
    entirely. A best-effort stdout echo is kept too, for direct/manual runs
    where no such path is configured.
    """
    print(message, file=sys.stdout, flush=True)
    if not settings.coding_write_evidence_log:
        return
    try:
        with open(settings.coding_write_evidence_log, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(message + "\n")
            fh.flush()
            os.fsync(fh.fileno())
    except OSError:
        # Evidence logging must never fail the request it is describing.
        pass


def _create_write_file_or_raise(arguments: dict[str, Any], settings: Settings) -> None:
    """Validate and atomically create the file a Write tool call requested.

    Never touches the filesystem for anything the checks reject. On success,
    the file already exists with the exact requested content by the time
    this returns -- Claude Code's own subsequent native Write execution is a
    same-bytes no-op, not a real second write of anything new. Logs
    controller-observed evidence either way (never the file content itself).
    """
    if not settings.coding_worktree_root:
        raise ProviderParseError(
            "llama-server requested Write with no worktree root configured for this session"
        )
    requested_path = arguments.get("file_path") if isinstance(arguments, dict) else None
    worktree_root = Path(settings.coding_worktree_root)
    try:
        resolved, byte_count = create_file_create_only(
            file_path=requested_path,
            content=arguments.get("content") if isinstance(arguments, dict) else None,
            worktree_root=worktree_root,
        )
    except WriteRejected as exc:
        _log_write_evidence(
            f"coding_write_rejected requested_path={requested_path!r} reason={exc.reason}",
            settings,
        )
        raise ProviderParseError(f"llama-server emitted an invalid Write call: {exc.reason}") from exc

    normalized = resolved.relative_to(worktree_root.resolve(strict=True)).as_posix()
    _log_write_evidence(
        f"coding_write_created requested_path={requested_path!r} "
        f"normalized_path={normalized} byte_count={byte_count}",
        settings,
    )


def _parse_tool_call(
    *,
    raw_calls: list[Any],
    content: Any,
    finish_reason: Any,
    request: CodingChatRequest,
    settings: Settings,
    usage: CodingUsage,
) -> CodingChatResponse:
    if finish_reason != "tool_calls":
        raise ProviderParseError(
            "llama-server tool call has an unsupported completion reason"
        )
    if len(raw_calls) != 1:
        raise ProviderParseError(
            "llama-server must return exactly one coding tool call"
        )
    if content is not None and not isinstance(content, str):
        raise ProviderParseError(
            "llama-server coding tool-call narration must be text"
        )
    if _completed_tool_rounds(request.messages) >= settings.coding_max_tool_turns:
        raise ProviderParseError(
            "llama-server requested a tool after the tool-turn budget was exhausted"
        )

    call = raw_calls[0]
    if not isinstance(call, dict) or call.get("type") != "function":
        raise ProviderParseError("llama-server returned a malformed coding tool call")
    tool_id = call.get("id")
    function = call.get("function")
    if not isinstance(tool_id, str) or not tool_id.strip():
        raise ProviderParseError("llama-server coding tool call is missing an id")
    if tool_id in _prior_tool_ids(request.messages):
        raise ProviderParseError("llama-server reused a coding tool call id")
    if not isinstance(function, dict):
        raise ProviderParseError("llama-server coding tool function is malformed")
    name = function.get("name")
    raw_arguments = function.get("arguments")
    schemas = _tool_schemas(request)
    allowlist = _effective_tool_allowlist(settings)
    if not isinstance(name, str) or name not in schemas or name not in allowlist:
        raise ProviderParseError("llama-server emitted an unknown coding tool")
    if not isinstance(raw_arguments, str):
        raise ProviderParseError("llama-server coding tool arguments must be JSON text")
    try:
        arguments = json.loads(raw_arguments)
    except json.JSONDecodeError as exc:
        raise ProviderParseError(
            "llama-server returned malformed coding tool arguments"
        ) from exc
    if not isinstance(arguments, dict):
        raise ProviderParseError(
            "llama-server coding tool arguments must decode to an object"
        )
    if name == APPROVED_TEST_TOOL_NAME:
        ok, reason = _approved_test_request_check(arguments)
        if not ok:
            raise ProviderParseError(f"llama-server emitted an invalid Bash call: {reason}")
        if _completed_test_invocations(request.messages) >= settings.coding_max_test_invocations:
            raise ProviderParseError(
                "llama-server requested Bash after the test-invocation budget was exhausted"
            )
        # Claude Code still owns the actual Bash executor. Its native tool
        # schema requires a command, so only this gateway turns the empty,
        # model-facing capability request into the session-trusted command,
        # wrapped for safe delivery through Claude Code's Bash execution
        # environment (see _shell_transport_command).
        arguments = {
            "command": _shell_transport_command(settings.coding_approved_test_command)
        }
    elif name == WRITE_TOOL_NAME:
        # Full schema validation (required fields, additionalProperties)
        # must happen before any filesystem side effect: an otherwise-
        # rejected call (e.g. carrying an extra field) must never create a
        # file first and get rejected second.
        try:
            validate_input_against_schema(arguments, schemas[name], tool_name=name)
        except ProviderInputError as exc:
            raise ProviderParseError(
                "llama-server emitted invalid coding tool arguments"
            ) from exc
        _create_write_file_or_raise(arguments, settings)

    try:
        result = finalize_semantic_result(
            response_id=_new_response_id(),
            model_alias=request.model_alias,
            result=CodingToolUseResult(
                tool_id=tool_id,
                name=name,
                input=arguments,
            ),
            tool_schemas=schemas,
        )
    except ProviderInputError as exc:
        raise ProviderParseError(
            "llama-server emitted invalid coding tool arguments"
        ) from exc
    return result.model_copy(update={"usage": usage})


def _parse_non_stream(
    body: bytes, request: CodingChatRequest, settings: Settings
) -> CodingChatResponse:
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProviderParseError("llama-server returned malformed coding JSON") from exc
    if not isinstance(parsed, dict):
        raise ProviderParseError("llama-server coding response must be an object")
    choices = parsed.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ProviderParseError("llama-server coding response has no choices")
    if len(choices) != 1:
        raise ProviderParseError("llama-server coding response has multiple choices")
    first = choices[0]
    if not isinstance(first, dict):
        raise ProviderParseError("llama-server coding choice is malformed")
    message = first.get("message")
    if not isinstance(message, dict):
        raise ProviderParseError("llama-server coding message is missing")
    usage = _parse_usage(parsed.get("usage"))
    raw_calls = message.get("tool_calls")
    if raw_calls is not None and not isinstance(raw_calls, list):
        raise ProviderParseError("llama-server coding tool_calls is malformed")
    if raw_calls:
        return _parse_tool_call(
            raw_calls=raw_calls,
            content=message.get("content"),
            finish_reason=first.get("finish_reason"),
            request=request,
            settings=settings,
            usage=usage,
        )
    if first.get("finish_reason") == "tool_calls":
        raise ProviderParseError("llama-server returned tool_calls without a tool call")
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
        usage=usage,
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


def _payload(
    request: CodingChatRequest, settings: Settings, *, stream: bool
) -> dict[str, Any]:
    validate_coding_request(request)
    generation = resolve_coding_generation(
        request,
        settings=settings,
        config_supports_top_p=True,
    )
    tools_requested = _tools_requested(request)
    tool_specs: list[dict[str, Any]] = []

    if tools_requested:
        if not settings.coding_llama_tools_enabled:
            raise ProviderInputError(LLAMA_SERVER_TOOLS_NOT_SUPPORTED)
        if stream:
            raise ProviderInputError(LLAMA_SERVER_TOOL_STREAM_NOT_SUPPORTED)
        if not request.tools:
            raise ProviderInputError(
                "llama-server coding tool continuation requires tool definitions"
            )
        if request.tool_choice is not None and request.tool_choice.type != "auto":
            raise ProviderInputError(
                "llama-server coding tools support only tool_choice=auto"
            )
        allowlist = _effective_tool_allowlist(settings)
        rejected = sorted(
            {tool.name for tool in request.tools if tool.name not in allowlist}
        )
        if rejected:
            raise ProviderInputError(
                f"llama-server coding tools outside the allowlist: {rejected}"
            )
        schemas = _tool_schemas(request)
        _validate_tool_history(request.messages, schemas, settings)
        rounds = _completed_tool_rounds(request.messages)
        if rounds > settings.coding_max_tool_turns:
            raise ProviderInputError(
                "coding transcript exceeds the configured tool-turn budget"
            )
        test_invocations = _completed_test_invocations(request.messages)
        if test_invocations > settings.coding_max_test_invocations:
            raise ProviderInputError(
                "coding transcript exceeds the configured test-invocation budget"
            )
        test_budget_exhausted = test_invocations >= settings.coding_max_test_invocations
        caller_system = (request.system or "").strip()
        system = caller_system or build_coding_system_prompt()
        if rounds == settings.coding_max_tool_turns:
            system = f"{system}\n\n{FINAL_ANSWER_DIRECTIVE}"
        else:
            system = f"{system}\n\n{SINGLE_TOOL_CALL_DIRECTIVE}"
            offered_tools = request.tools
            if test_budget_exhausted:
                # The Bash budget for this session is used up: stop advertising
                # it (the model cannot request what it is never offered), while
                # Read/Edit remain available under the ordinary turn budget.
                # _parse_tool_call's own budget check is the authoritative
                # backstop regardless of what is offered here.
                offered_tools = [
                    tool for tool in request.tools if tool.name != APPROVED_TEST_TOOL_NAME
                ]
            elif settings.coding_approved_test_command and any(
                tool.name == APPROVED_TEST_TOOL_NAME for tool in request.tools
            ):
                system = (
                    f"{system}\n\nYou may request the session-approved test via the Bash "
                    f"tool with an empty argument object, at most "
                    f"{settings.coding_max_test_invocations} times this session. "
                    "Do not send command text or any Bash arguments."
                )
            tool_specs = [
                {
                    "type": "function",
                    "function": {
                        "name": tool.name,
                        "description": tool.description or "",
                        "parameters": (
                            APPROVED_TEST_REQUEST_SCHEMA
                            if tool.name == APPROVED_TEST_TOOL_NAME
                            else tool.input_schema or {"type": "object"}
                        ),
                    },
                }
                for tool in offered_tools
            ]
        messages = _tool_aware_messages(request, system=system)
    else:
        system, history, latest = build_coding_history(request)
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
    if tool_specs:
        payload["tools"] = tool_specs
        payload["tool_choice"] = "auto"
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
            result = _parse_non_stream(body, request, self._settings)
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
