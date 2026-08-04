"""Adversarial tests for native llama-server coding tool calls."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

import pytest

from app.coding_models import CodingChatRequest
from app.config import Settings, get_settings
from app.providers.base import ProviderInputError, ProviderParseError
from app.providers.llama_server_coding import _parse_non_stream, _payload


def _settings(**changes: Any) -> Settings:
    values: dict[str, Any] = {
        "coding_backend": "llama_server",
        "coding_llama_model": "configured-coder",
        "coding_llama_tools_enabled": True,
        "coding_max_tool_turns": 4,
    }
    values.update(changes)
    return replace(get_settings(), **values)


def _tools() -> list[dict[str, Any]]:
    return [
        {
            "name": "Read",
            "description": "Read a file.",
            "input_schema": {
                "type": "object",
                "properties": {"file_path": {"type": "string"}},
                "required": ["file_path"],
                "additionalProperties": False,
            },
        },
        {
            "name": "Edit",
            "description": "Replace exact text in a file.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string"},
                    "old_string": {"type": "string"},
                    "new_string": {"type": "string"},
                },
                "required": ["file_path", "old_string", "new_string"],
                "additionalProperties": False,
            },
        },
    ]


def _request(
    *,
    messages: list[dict[str, Any]] | None = None,
    tools: list[dict[str, Any]] | None = None,
    tool_choice: dict[str, Any] | None = None,
) -> CodingChatRequest:
    return CodingChatRequest.model_validate(
        {
            "model_alias": "coding_fast",
            "system": "Caller instructions",
            "messages": messages or [{"role": "user", "content": "Inspect the file."}],
            "max_tokens": 256,
            "temperature": 0.2,
            "tools": _tools() if tools is None else tools,
            "tool_choice": {"type": "auto"} if tool_choice is None else tool_choice,
        }
    )


def _round_messages(count: int) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = [{"role": "user", "content": "Begin."}]
    for index in range(count):
        tool_id = f"call_{index}"
        messages.extend(
            [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": tool_id,
                            "name": "Read",
                            "input": {"file_path": f"C:/repo/file-{index}.py"},
                        }
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": f"result-{index}",
                        }
                    ],
                },
            ]
        )
    return messages


def _native_call(
    *,
    tool_id: str = "native_call_1",
    name: str = "Read",
    arguments: Any = '{"file_path":"C:/repo/file.py"}',
) -> dict[str, Any]:
    return {
        "id": tool_id,
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }


def _native_response(
    *,
    message: dict[str, Any],
    finish_reason: str = "tool_calls",
) -> bytes:
    return json.dumps(
        {
            "choices": [
                {
                    "message": message,
                    "finish_reason": finish_reason,
                }
            ],
            "usage": {"prompt_tokens": 17, "completion_tokens": 5},
        }
    ).encode()


def test_settings_gate_defaults_off_and_turn_bound_is_validated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("SCOUT_ENABLE_REAL_CODING_TOOLS_LLAMA", raising=False)
    monkeypatch.delenv("SCOUT_CODING_MAX_TOOL_TURNS", raising=False)
    settings = Settings.from_env()
    assert settings.coding_llama_tools_enabled is False
    assert settings.coding_max_tool_turns == 4

    monkeypatch.setenv("SCOUT_CODING_MAX_TOOL_TURNS", "13")
    with pytest.raises(ValueError, match="SCOUT_CODING_MAX_TOOL_TURNS"):
        Settings.from_env()


def test_gate_disabled_fails_before_building_a_live_payload() -> None:
    with pytest.raises(ProviderInputError, match="not supported"):
        _payload(
            _request(),
            _settings(coding_llama_tools_enabled=False),
            stream=False,
        )


def test_native_payload_is_auto_only_and_exactly_allowlisted() -> None:
    payload = _payload(_request(), _settings(), stream=False)
    assert payload["stream"] is False
    assert payload["tool_choice"] == "auto"
    assert [item["function"]["name"] for item in payload["tools"]] == [
        "Read",
        "Edit",
    ]
    assert payload["messages"] == [
        {
            "role": "system",
            "content": (
                "Caller instructions\n\nWhen using a tool, return exactly one tool "
                "call and no assistant text in that response. Never combine prose "
                "with a tool call."
            ),
        },
        {"role": "user", "content": "Inspect the file."},
    ]


def test_continuation_preserves_tool_call_id_and_result_pairing() -> None:
    request = _request(messages=_round_messages(1))
    payload = _payload(request, _settings(), stream=False)
    assert [message["role"] for message in payload["messages"]] == [
        "system",
        "user",
        "assistant",
        "tool",
    ]
    assistant = payload["messages"][2]
    tool_result = payload["messages"][3]
    assert assistant["tool_calls"][0]["id"] == "call_0"
    assert json.loads(assistant["tool_calls"][0]["function"]["arguments"]) == {
        "file_path": "C:/repo/file-0.py"
    }
    assert tool_result["tool_call_id"] == "call_0"
    assert tool_result["content"] == "result-0"


def test_turn_budget_withholds_tools_then_rejects_excess_history() -> None:
    at_cap = _payload(
        _request(messages=_round_messages(4)),
        _settings(),
        stream=False,
    )
    assert "tools" not in at_cap
    assert "tool_choice" not in at_cap
    assert "budget is exhausted" in at_cap["messages"][0]["content"]
    assert "Never combine prose" not in at_cap["messages"][0]["content"]

    with pytest.raises(ProviderInputError, match="tool-turn budget"):
        _payload(
            _request(messages=_round_messages(5)),
            _settings(),
            stream=False,
        )


@pytest.mark.parametrize(
    ("changes", "match"),
    [
        (
            {"tools": [{"name": "Bash", "input_schema": {"type": "object"}}]},
            "outside the allowlist",
        ),
        ({"tool_choice": {"type": "none"}}, "only tool_choice=auto"),
    ],
)
def test_payload_rejects_broader_or_non_auto_tool_contracts(
    changes: dict[str, Any],
    match: str,
) -> None:
    with pytest.raises(ProviderInputError, match=match):
        _payload(_request(**changes), _settings(), stream=False)


def test_payload_rejects_unknown_or_schema_invalid_tool_history() -> None:
    unknown = _round_messages(1)
    unknown[1]["content"][0]["name"] = "Bash"
    with pytest.raises(ProviderInputError, match="unknown tool name"):
        _payload(_request(messages=unknown), _settings(), stream=False)

    invalid = _round_messages(1)
    invalid[1]["content"][0]["input"] = {"file_path": 42}
    with pytest.raises(ProviderInputError, match="schema validation"):
        _payload(_request(messages=invalid), _settings(), stream=False)


def test_tool_payload_rejects_upstream_streaming() -> None:
    with pytest.raises(ProviderInputError, match="buffered"):
        _payload(_request(), _settings(), stream=True)


def test_valid_native_call_preserves_id_schema_and_usage() -> None:
    response = _parse_non_stream(
        _native_response(
            message={"content": "", "tool_calls": [_native_call()]}
        ),
        _request(),
        _settings(),
    )
    assert response.stop_reason == "tool_use"
    assert response.content[0].type == "tool_use"
    assert response.content[0].id == "native_call_1"
    assert response.content[0].name == "Read"
    assert response.content[0].input == {"file_path": "C:/repo/file.py"}
    assert response.usage.input_tokens == 17
    assert response.usage.output_tokens == 5


@pytest.mark.parametrize(
    ("message", "finish_reason"),
    [
        (
            {
                "content": "",
                "tool_calls": [_native_call(), _native_call(tool_id="second")],
            },
            "tool_calls",
        ),
        (
            {"content": "", "tool_calls": [_native_call(name="Write")]},
            "tool_calls",
        ),
        (
            {"content": "", "tool_calls": [_native_call(arguments="{bad")]},
            "tool_calls",
        ),
        (
            {"content": "", "tool_calls": [_native_call(arguments="[]")]},
            "tool_calls",
        ),
        (
            {"content": "also text", "tool_calls": [_native_call()]},
            "tool_calls",
        ),
        (
            {
                "content": "",
                "tool_calls": [_native_call(tool_id="")],
            },
            "tool_calls",
        ),
        (
            {
                "content": "",
                "tool_calls": [
                    _native_call(arguments='{"file_path":42}')
                ],
            },
            "tool_calls",
        ),
        (
            {"content": "", "tool_calls": [_native_call()]},
            "stop",
        ),
        (
            {"content": "", "tool_calls": []},
            "tool_calls",
        ),
    ],
)
def test_malformed_or_ambiguous_native_calls_fail_closed(
    message: dict[str, Any],
    finish_reason: str,
) -> None:
    with pytest.raises(ProviderParseError):
        _parse_non_stream(
            _native_response(message=message, finish_reason=finish_reason),
            _request(),
            _settings(),
        )


def test_reused_native_tool_id_fails_closed() -> None:
    request = _request(messages=_round_messages(1))
    with pytest.raises(ProviderParseError, match="reused"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(tool_id="call_0")],
                }
            ),
            request,
            _settings(),
        )


def test_model_cannot_call_after_budget_is_exhausted() -> None:
    request = _request(messages=_round_messages(4))
    with pytest.raises(ProviderParseError, match="budget"):
        _parse_non_stream(
            _native_response(
                message={"content": "", "tool_calls": [_native_call()]}
            ),
            request,
            _settings(),
        )
