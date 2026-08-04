"""Adversarial tests for the single approved-test-command Bash boundary.

The approved command is process-local Settings, read once from
SCOUT_CODING_APPROVED_TEST_COMMAND when this ai-gateway process starts. No
request field can supply, change, or widen it; a different Settings instance
(a different session's process) models a different session's configuration.
"""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

import pytest

from app.coding_models import CodingChatRequest
from app.config import Settings, get_settings
from app.providers.base import ProviderInputError, ProviderParseError
from app.providers.llama_server_coding import (
    _completed_test_invocations,
    _normalize_command,
    _parse_non_stream,
    _payload,
)

APPROVED_COMMAND = "python -m pytest services/ai-gateway/tests/test_specific_file.py -q"


def _settings(**changes: Any) -> Settings:
    values: dict[str, Any] = {
        "coding_backend": "llama_server",
        "coding_llama_model": "configured-coder",
        "coding_llama_tools_enabled": True,
        "coding_max_tool_turns": 6,
        "coding_approved_test_command": APPROVED_COMMAND,
        "coding_max_test_invocations": 2,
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


def _bash_tool() -> dict[str, Any]:
    # Mirrors Claude Code's own built-in Bash tool schema shape.
    return {
        "name": "Bash",
        "description": "Run a shell command.",
        "input_schema": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "description": {"type": "string"},
                "timeout": {"type": "integer"},
            },
            "required": ["command"],
            "additionalProperties": False,
        },
    }


def _tools() -> list[dict[str, Any]]:
    return [_read_tool(), _bash_tool()]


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
            "messages": messages or [{"role": "user", "content": "Run the test."}],
            "max_tokens": 256,
            "temperature": 0.2,
            "tools": _tools() if tools is None else tools,
            "tool_choice": {"type": "auto"} if tool_choice is None else tool_choice,
        }
    )


def _bash_round_messages(commands: list[str]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = [{"role": "user", "content": "Begin."}]
    for index, command in enumerate(commands):
        tool_id = f"bash_call_{index}"
        messages.extend(
            [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": tool_id,
                            "name": "Bash",
                            "input": {"command": command},
                        }
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": "1 passed",
                        }
                    ],
                },
            ]
        )
    return messages


def _native_call(
    *,
    tool_id: str = "native_bash_1",
    name: str = "Bash",
    arguments: Any = None,
) -> dict[str, Any]:
    if arguments is None:
        arguments = json.dumps({"command": APPROVED_COMMAND})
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
            "choices": [{"message": message, "finish_reason": finish_reason}],
            "usage": {"prompt_tokens": 21, "completion_tokens": 6},
        }
    ).encode()


# --- normalization -----------------------------------------------------


def test_normalize_command_collapses_whitespace_only() -> None:
    assert _normalize_command("  python   -m  pytest  \n") == "python -m pytest"
    assert _normalize_command(APPROVED_COMMAND) == APPROVED_COMMAND


# --- request-time allowlist / configuration ----------------------------


def test_bash_absent_from_allowlist_when_no_command_configured() -> None:
    settings = _settings(coding_approved_test_command=None)
    with pytest.raises(ProviderInputError, match="outside the allowlist"):
        _payload(_request(), settings, stream=False)


def test_bash_present_in_allowlist_when_command_configured() -> None:
    settings = _settings()
    payload = _payload(_request(), settings, stream=False)
    names = {t["function"]["name"] for t in payload["tools"]}
    assert names == {"Read", "Bash"}


def test_system_prompt_states_the_exact_approved_command() -> None:
    settings = _settings()
    payload = _payload(_request(), settings, stream=False)
    system_message = payload["messages"][0]["content"]
    assert APPROVED_COMMAND in system_message
    assert str(settings.coding_max_test_invocations) in system_message


# --- exact-match enforcement (response side, via _parse_non_stream) ----


def test_exact_approved_command_accepted() -> None:
    settings = _settings()
    response = _parse_non_stream(
        _native_response(message={"content": "", "tool_calls": [_native_call()]}),
        _request(),
        settings,
    )
    assert response.stop_reason == "tool_use"
    assert response.content[0].name == "Bash"
    assert response.content[0].input == {"command": APPROVED_COMMAND}
    assert response.content[0].id == "native_bash_1"


def test_harmless_description_field_alongside_exact_command_accepted() -> None:
    # Claude Code's real Bash tool schema commonly includes a caller-facing
    # "description" alongside "command"; it carries no execution semantics
    # and must not be rejected the way timeout/run_in_background are.
    settings = _settings()
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "",
                "tool_calls": [
                    _native_call(
                        arguments=json.dumps(
                            {"command": APPROVED_COMMAND, "description": "Run the focused test"}
                        )
                    )
                ],
            }
        ),
        _request(),
        settings,
    )
    assert response.content[0].input == {
        "command": APPROVED_COMMAND,
        "description": "Run the focused test",
    }


def test_non_string_description_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="description must be a string"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(
                            arguments=json.dumps(
                                {"command": APPROVED_COMMAND, "description": 12345}
                            )
                        )
                    ],
                }
            ),
            _request(),
            settings,
        )


@pytest.mark.parametrize(
    "tampered_command",
    [
        APPROVED_COMMAND[:-1],  # one character removed
        APPROVED_COMMAND + "x",  # one character appended
        APPROVED_COMMAND + " && echo pwned",
        APPROVED_COMMAND + "; echo pwned",
        APPROVED_COMMAND + " | tee out.txt",
        APPROVED_COMMAND + " > out.txt",
        APPROVED_COMMAND + " 2>&1",
        "cmd /c " + APPROVED_COMMAND,
        "powershell -Command \"" + APPROVED_COMMAND + "\"",
        APPROVED_COMMAND + " --extra-flag",
        "cd .. && " + APPROVED_COMMAND,
        "python -m pytest services/ai-gateway/tests/ -q",  # different, broader command
    ],
)
def test_tampered_command_rejected(tampered_command: str) -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="does not match the approved test command"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(arguments=json.dumps({"command": tampered_command}))
                    ],
                }
            ),
            _request(),
            settings,
        )


def test_execution_affecting_extra_field_rejected_even_with_correct_command() -> None:
    # timeout/run_in_background can change what actually happens client-side;
    # unlike the harmless "description" field, these are never tolerated.
    settings = _settings()
    with pytest.raises(ProviderParseError, match="unsupported fields"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(
                            arguments=json.dumps(
                                {"command": APPROVED_COMMAND, "timeout": 5000}
                            )
                        )
                    ],
                }
            ),
            _request(),
            settings,
        )


def test_missing_session_configuration_rejects_any_bash_call() -> None:
    settings = _settings(coding_approved_test_command=None)
    with pytest.raises(ProviderParseError, match="unknown coding tool"):
        _parse_non_stream(
            _native_response(message={"content": "", "tool_calls": [_native_call()]}),
            _request(tools=[_read_tool()]),
            settings,
        )


def test_command_approved_for_a_different_session_is_rejected() -> None:
    other_session_settings = _settings(
        coding_approved_test_command="python -m pytest services/other/tests/test_x.py -q"
    )
    with pytest.raises(ProviderParseError, match="does not match the approved test command"):
        _parse_non_stream(
            _native_response(message={"content": "", "tool_calls": [_native_call()]}),
            _request(),
            other_session_settings,
        )


def test_malformed_json_arguments_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="malformed coding tool arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(arguments="{command: not json")],
                }
            ),
            _request(),
            settings,
        )


def test_non_object_arguments_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="decode to an object"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(arguments=json.dumps([APPROVED_COMMAND]))],
                }
            ),
            _request(),
            settings,
        )


def test_command_not_a_string_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="Bash command must be a string"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(arguments=json.dumps({"command": 12345}))],
                }
            ),
            _request(),
            settings,
        )


def test_parallel_bash_and_edit_call_rejected() -> None:
    # One assistant turn may carry at most one tool_calls entry; llama-server
    # returning two (Bash + Edit) is rejected before either is honored.
    settings = _settings()
    edit_call = {
        "id": "native_edit_1",
        "type": "function",
        "function": {
            "name": "Edit",
            "arguments": json.dumps(
                {"file_path": "x.py", "old_string": "a", "new_string": "b"}
            ),
        },
    }
    with pytest.raises(ProviderParseError, match="exactly one coding tool call"):
        _parse_non_stream(
            _native_response(
                message={"content": "", "tool_calls": [_native_call(), edit_call]}
            ),
            _request(tools=[_read_tool(), _bash_tool(), {
                "name": "Edit",
                "description": "Edit a file.",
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
            }]),
            settings,
        )


# --- invocation budget ---------------------------------------------------


def test_completed_test_invocations_counts_only_bash() -> None:
    messages = _bash_round_messages([APPROVED_COMMAND])
    request = CodingChatRequest.model_validate(
        {
            "model_alias": "coding_fast",
            "messages": messages + [{"role": "user", "content": "continue"}],
            "tools": _tools(),
        }
    )
    assert _completed_test_invocations(request.messages) == 1


def test_bash_withheld_from_offer_once_budget_is_exhausted() -> None:
    # Graceful degradation: once the Bash budget is used up, ai-gateway stops
    # advertising it to the model (Read/Edit remain available under the
    # ordinary turn budget) rather than rejecting the whole request. The
    # response-parse-time check is the authoritative backstop if the model
    # requests it anyway (see test_third_bash_call_rejected_at_response_parse_time_too).
    settings = _settings(coding_max_test_invocations=2)
    messages = _bash_round_messages([APPROVED_COMMAND, APPROVED_COMMAND])
    request = _request(messages=messages)
    payload = _payload(request, settings, stream=False)
    offered = {t["function"]["name"] for t in payload.get("tools", [])}
    assert "Bash" not in offered
    assert "Read" in offered


def test_fourth_bash_call_over_the_hard_cap_rejected_at_request_time() -> None:
    # Exceeding (not merely reaching) the configured budget still fails the
    # whole request closed, matching the general tool-turn budget's own
    # "strictly exceeds" rule.
    settings = _settings(coding_max_test_invocations=2, coding_max_tool_turns=6)
    messages = _bash_round_messages(
        [APPROVED_COMMAND, APPROVED_COMMAND, APPROVED_COMMAND]
    )
    with pytest.raises(ProviderInputError, match="test-invocation budget"):
        _payload(_request(messages=messages), settings, stream=False)


def test_third_bash_call_rejected_at_response_parse_time_too() -> None:
    settings = _settings(coding_max_test_invocations=2)
    messages = _bash_round_messages([APPROVED_COMMAND, APPROVED_COMMAND])
    request = _request(messages=messages)
    with pytest.raises(ProviderParseError, match="test-invocation budget"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(tool_id="native_bash_3")],
                }
            ),
            request,
            settings,
        )


def test_second_bash_call_within_budget_accepted() -> None:
    settings = _settings(coding_max_test_invocations=2)
    messages = _bash_round_messages([APPROVED_COMMAND])
    request = _request(messages=messages)
    response = _parse_non_stream(
        _native_response(
            message={"content": "", "tool_calls": [_native_call(tool_id="native_bash_2")]}
        ),
        request,
        settings,
    )
    assert response.content[0].id == "native_bash_2"


# --- historical transcript re-validation --------------------------------


def test_tampered_historical_bash_call_fails_closed() -> None:
    settings = _settings()
    messages = _bash_round_messages(["python -m pytest --something-else -q"])
    with pytest.raises(ProviderInputError, match="invalid Bash call"):
        _payload(_request(messages=messages), settings, stream=False)


# --- call-ID continuity, output passthrough, no hidden failures ---------


def test_bash_tool_call_id_is_preserved_exactly() -> None:
    settings = _settings()
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "",
                "tool_calls": [_native_call(tool_id="Bom5O7ysNLzCpDe9itmvMfv5IX4H1lKZ")],
            }
        ),
        _request(),
        settings,
    )
    assert response.content[0].id == "Bom5O7ysNLzCpDe9itmvMfv5IX4H1lKZ"


def test_reused_bash_tool_call_id_fails_closed() -> None:
    settings = _settings()
    messages = _bash_round_messages([APPROVED_COMMAND])
    messages.append({"role": "user", "content": "continue"})
    request = _request(messages=messages)
    with pytest.raises(ProviderParseError, match="reused"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [_native_call(tool_id="bash_call_0")],
                }
            ),
            request,
            settings,
        )


def test_failing_test_result_is_forwarded_unmodified_not_hidden() -> None:
    # The gateway never inspects or rewrites tool_result content: a nonzero
    # exit code / failure text passes through exactly as the client sent it.
    settings = _settings()
    tool_id = "bash_call_0"
    messages = [
        {"role": "user", "content": "Begin."},
        {
            "role": "assistant",
            "content": [
                {
                    "type": "tool_use",
                    "id": tool_id,
                    "name": "Bash",
                    "input": {"command": APPROVED_COMMAND},
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": tool_id,
                    "content": "FAILED services/x/test_y.py::test_z\nExit code: 1",
                    "is_error": True,
                }
            ],
        },
    ]
    payload = _payload(_request(messages=messages), settings, stream=False)
    tool_message = next(m for m in payload["messages"] if m.get("role") == "tool")
    assert tool_message["content"] == (
        "Tool error:\nFAILED services/x/test_y.py::test_z\nExit code: 1"
    )
    assert tool_message["tool_call_id"] == tool_id


# --- no fallback ----------------------------------------------------------


def test_no_fallback_when_tools_disabled_entirely() -> None:
    settings = _settings(coding_llama_tools_enabled=False)
    with pytest.raises(ProviderInputError, match="not supported"):
        _payload(_request(), settings, stream=False)
