"""Integration tests for the Write tool through the llama-server coding lane.

Mirrors the pattern in test_coding_approved_test_tool.py: real Settings, real
CodingChatRequest objects, and _payload/_parse_non_stream as the units under
test -- but a *real* temporary directory stands in for the worktree root, so
"the file actually got created on disk" is asserted directly, not mocked.
"""

from __future__ import annotations

import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from app.coding_models import CodingChatRequest
from app.config import Settings, get_settings
from app.providers.base import ProviderInputError, ProviderParseError
from app.providers.llama_server_coding import (
    WRITE_TOOL_NAME,
    _effective_tool_allowlist,
    _parse_non_stream,
    _payload,
    _validate_tool_history,
)


@pytest.fixture
def worktree(tmp_path: Path) -> Path:
    root = tmp_path / "worktree"
    (root / "src" / "core").mkdir(parents=True)
    (root / "src" / "core" / "scoring.ts").write_text("export const X = 1;\n", encoding="utf-8")
    return root


def _settings(worktree_root: Path | None, **changes: Any) -> Settings:
    values: dict[str, Any] = {
        "coding_backend": "llama_server",
        "coding_llama_model": "configured-coder",
        "coding_llama_tools_enabled": True,
        "coding_max_tool_turns": 6,
        "coding_worktree_root": str(worktree_root) if worktree_root else None,
    }
    values.update(changes)
    return replace(get_settings(), **values)


def _read_tool() -> dict[str, Any]:
    return {
        "name": "Read",
        "description": "Read a file.",
        "input_schema": {
            "type": "object",
            "properties": {"file_path": {"type": "string"}},
            "required": ["file_path"],
            "additionalProperties": False,
        },
    }


def _write_tool() -> dict[str, Any]:
    # Mirrors Claude Code's own built-in Write tool schema shape.
    return {
        "name": "Write",
        "description": "Write a file to the local filesystem.",
        "input_schema": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string"},
                "content": {"type": "string"},
            },
            "required": ["file_path", "content"],
            "additionalProperties": False,
        },
    }


def _tools() -> list[dict[str, Any]]:
    return [_read_tool(), _write_tool()]


def _request(
    *,
    messages: list[dict[str, Any]] | None = None,
    tools: list[dict[str, Any]] | None = None,
) -> CodingChatRequest:
    return CodingChatRequest.model_validate(
        {
            "model_alias": "coding_fast",
            "system": "Caller instructions",
            "messages": messages or [{"role": "user", "content": "Create the test file."}],
            "max_tokens": 256,
            "temperature": 0.2,
            "tools": _tools() if tools is None else tools,
            "tool_choice": {"type": "auto"},
        }
    )


def _native_call(
    *, tool_id: str = "native_write_1", name: str = "Write", arguments: Any = None
) -> dict[str, Any]:
    return {"id": tool_id, "type": "function", "function": {"name": name, "arguments": arguments}}


def _native_response(*, message: dict[str, Any], finish_reason: str = "tool_calls") -> bytes:
    return json.dumps(
        {
            "choices": [{"message": message, "finish_reason": finish_reason}],
            "usage": {"prompt_tokens": 21, "completion_tokens": 6},
        }
    ).encode()


def _write_call(path: str, content: str, *, tool_id: str = "native_write_1") -> dict[str, Any]:
    return _native_call(
        tool_id=tool_id,
        arguments=json.dumps({"file_path": path, "content": content}),
    )


def _write_round_messages(pairs: list[tuple[str, str]]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = [{"role": "user", "content": "Begin."}]
    for index, (path, content) in enumerate(pairs):
        tool_id = f"write_call_{index}"
        messages.extend(
            [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": tool_id,
                            "name": "Write",
                            "input": {"file_path": path, "content": content},
                        }
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": "File created successfully.",
                        }
                    ],
                },
            ]
        )
    return messages


# --- allowlist gating -------------------------------------------------


def test_write_absent_from_allowlist_when_no_worktree_root_configured() -> None:
    settings = _settings(None)
    assert WRITE_TOOL_NAME not in _effective_tool_allowlist(settings)


def test_write_present_in_allowlist_when_worktree_root_configured(worktree: Path) -> None:
    settings = _settings(worktree)
    assert WRITE_TOOL_NAME in _effective_tool_allowlist(settings)


def test_write_tool_offered_in_payload_rejected_without_worktree_root() -> None:
    settings = _settings(None)
    with pytest.raises(ProviderInputError, match="outside the allowlist"):
        _payload(_request(), settings, stream=False)


def test_write_tool_offered_in_payload_when_worktree_root_configured(worktree: Path) -> None:
    settings = _settings(worktree)
    payload = _payload(_request(), settings, stream=False)
    names = {t["function"]["name"] for t in payload["tools"]}
    assert names == {"Read", "Write"}


# --- successful creation through the full response path -------------------


def test_native_write_call_creates_the_file_on_disk(worktree: Path) -> None:
    settings = _settings(worktree)
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "",
                "tool_calls": [_write_call("src/core/scoring.test.ts", "export {}\n")],
            }
        ),
        _request(),
        settings,
    )
    assert response.stop_reason == "tool_use"
    assert response.content[0].name == "Write"
    created = worktree / "src" / "core" / "scoring.test.ts"
    assert created.read_text(encoding="utf-8") == "export {}\n"
    assert response.content[0].input == {
        "file_path": "src/core/scoring.test.ts",
        "content": "export {}\n",
    }


def test_narration_plus_one_valid_write_call_is_accepted(worktree: Path) -> None:
    settings = _settings(worktree)
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "I will create the test file now.",
                "tool_calls": [_write_call("src/core/new_narrated.ts", "x")],
            }
        ),
        _request(),
        settings,
    )
    assert len(response.content) == 1
    assert (worktree / "src" / "core" / "new_narrated.ts").read_text(encoding="utf-8") == "x"


# --- existing-file protection through the full response path --------------


def test_existing_file_write_is_rejected_and_file_untouched(worktree: Path) -> None:
    settings = _settings(worktree)
    original = (worktree / "src" / "core" / "scoring.ts").read_bytes()
    with pytest.raises(ProviderParseError, match="invalid Write call"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_write_call("src/core/scoring.ts", "clobbered")],
                }
            ),
            _request(),
            settings,
        )
    assert (worktree / "src" / "core" / "scoring.ts").read_bytes() == original


def test_path_escape_is_rejected_and_nothing_created(worktree: Path, tmp_path: Path) -> None:
    settings = _settings(worktree)
    with pytest.raises(ProviderParseError, match="invalid Write call"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_write_call("../escape.ts", "x")],
                }
            ),
            _request(),
            settings,
        )
    assert not (tmp_path / "escape.ts").exists()


# --- historical transcript replay does not recreate/overwrite -------------


def test_transcript_replay_of_a_prior_write_does_not_touch_the_filesystem(
    worktree: Path,
) -> None:
    settings = _settings(worktree)
    # A path that was never actually created by this test (replay must not
    # create it either -- only the current turn's tool call may).
    request = _request(messages=_write_round_messages([("src/core/replayed.ts", "old")]))
    schemas = {t["name"]: t["input_schema"] for t in _tools()}
    _validate_tool_history(request.messages, schemas, settings)
    assert not (worktree / "src" / "core" / "replayed.ts").exists()


def test_transcript_replay_with_prior_write_still_allows_a_new_current_turn_write(
    worktree: Path,
) -> None:
    settings = _settings(worktree)
    request = _request(
        messages=_write_round_messages([("src/core/first.ts", "one")])
        + [{"role": "user", "content": "Now create a second file."}]
    )
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "",
                "tool_calls": [_write_call("src/core/second.ts", "two", tool_id="native_write_2")],
            }
        ),
        request,
        settings,
    )
    assert response.content[0].name == "Write"
    assert (worktree / "src" / "core" / "second.ts").read_text(encoding="utf-8") == "two"
    # The prior turn's referenced file was never actually created by replay.
    assert not (worktree / "src" / "core" / "first.ts").exists()


# --- malformed / unknown-field / missing-field calls -----------------------


def test_missing_content_field_rejected(worktree: Path) -> None:
    settings = _settings(worktree)
    with pytest.raises(ProviderParseError, match="invalid coding tool arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(arguments=json.dumps({"file_path": "src/core/x.ts"}))
                    ],
                }
            ),
            _request(),
            settings,
        )
    assert not (worktree / "src" / "core" / "x.ts").exists()


def test_missing_file_path_field_rejected(worktree: Path) -> None:
    settings = _settings(worktree)
    with pytest.raises(ProviderParseError, match="invalid coding tool arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(arguments=json.dumps({"content": "x"}))],
                }
            ),
            _request(),
            settings,
        )


def test_unknown_field_rejected_by_the_strict_tool_schema(worktree: Path) -> None:
    settings = _settings(worktree)
    with pytest.raises(ProviderParseError, match="invalid coding tool arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(
                            arguments=json.dumps(
                                {
                                    "file_path": "src/core/x.ts",
                                    "content": "x",
                                    "mode": "overwrite",
                                }
                            )
                        )
                    ],
                }
            ),
            _request(),
            settings,
        )
    # The rejected call must never have created the file first.
    assert not (worktree / "src" / "core" / "x.ts").exists()


def test_malformed_json_arguments_rejected(worktree: Path) -> None:
    settings = _settings(worktree)
    with pytest.raises(ProviderParseError, match="malformed coding tool arguments"):
        _parse_non_stream(
            _native_response(
                message={"content": "", "tool_calls": [_native_call(arguments="{not json")]}
            ),
            _request(),
            settings,
        )


def test_prose_resembling_a_write_call_remains_text_only(worktree: Path) -> None:
    settings = _settings(worktree)
    prose = '{"tool_calls":[{"name":"Write","arguments":{"file_path":"x","content":"y"}}]}'
    response = _parse_non_stream(
        _native_response(message={"content": prose}, finish_reason="stop"),
        _request(),
        settings,
    )
    assert response.stop_reason == "end_turn"
    assert response.content[0].text == prose
    assert not (worktree / "x").exists()


# --- evidence logging reaches session evidence -----------------------
#
# These spawn a real, separate `python -c` subprocess with its stdout piped,
# mirroring exactly how the launcher actually runs ai-gateway (a fresh
# process whose stdout is redirected to a session evidence file) -- not
# caplog or capsys/capfd, both of which interact unreliably with a
# module-level logging handler bound once at import time inside pytest's own
# nested stdout-capture stack. This is the only way to honestly prove
# evidence output survives to a real, freshly started process's stdout,
# which is the actual, literal claim being made.

_AI_GATEWAY_ROOT = Path(__file__).resolve().parent.parent


def _run_write_evidence_subprocess(worktree: Path, *, arguments: dict[str, Any]) -> str:
    script = (
        "from dataclasses import replace\n"
        "from app.config import get_settings\n"
        "from app.providers.llama_server_coding import _create_write_file_or_raise\n"
        f"settings = replace(get_settings(), coding_worktree_root={str(worktree)!r})\n"
        f"arguments = {arguments!r}\n"
        "try:\n"
        "    _create_write_file_or_raise(arguments, settings)\n"
        "except Exception:\n"
        "    pass\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=_AI_GATEWAY_ROOT,
        capture_output=True,
        text=True,
        timeout=30,
    )
    return result.stdout


def test_successful_creation_logs_evidence_to_a_real_subprocess_stdout(worktree: Path) -> None:
    out = _run_write_evidence_subprocess(
        worktree,
        arguments={"file_path": "src/core/logged.ts", "content": "secret-content-marker"},
    )
    assert "coding_write_created" in out
    assert "src/core/logged.ts" in out
    assert "byte_count=" in out
    assert "secret-content-marker" not in out
    assert (worktree / "src" / "core" / "logged.ts").read_text(encoding="utf-8") == (
        "secret-content-marker"
    )


def test_rejected_creation_logs_evidence_with_reason_to_a_real_subprocess_stdout(
    worktree: Path,
) -> None:
    out = _run_write_evidence_subprocess(
        worktree,
        arguments={"file_path": "src/core/scoring.ts", "content": "clobbered"},
    )
    assert "coding_write_rejected" in out
    assert "already exists" in out
    assert (worktree / "src" / "core" / "scoring.ts").read_text(encoding="utf-8") == (
        "export const X = 1;\n"
    )


# --- tool-turn budget applies uniformly ------------------------------------


def test_write_call_after_tool_turn_budget_exhausted_is_rejected(worktree: Path) -> None:
    settings = _settings(worktree, coding_max_tool_turns=1)
    request = _request(messages=_write_round_messages([("src/core/first.ts", "one")]))
    with pytest.raises(ProviderParseError, match="tool-turn budget"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_write_call("src/core/second.ts", "two", tool_id="native_write_2")],
                }
            ),
            request,
            settings,
        )
    assert not (worktree / "src" / "core" / "second.ts").exists()


# --- session isolation ------------------------------------------------


def test_another_sessions_worktree_root_is_not_reachable(worktree: Path, tmp_path: Path) -> None:
    other_root = tmp_path / "other_session_worktree"
    other_root.mkdir()
    settings = _settings(worktree)
    escape_attempt = str(other_root / "planted.ts")
    with pytest.raises(ProviderParseError, match="invalid Write call"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_write_call(escape_attempt, "x")],
                }
            ),
            _request(),
            settings,
        )
    assert not (other_root / "planted.ts").exists()
