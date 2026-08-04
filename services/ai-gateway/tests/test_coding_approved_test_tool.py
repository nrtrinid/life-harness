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
    _parse_non_stream,
    _payload,
    _shell_transport_command,
)

APPROVED_COMMAND = "python -m pytest services/ai-gateway/tests/test_specific_file.py -q"
APPROVED_COMMAND_TRANSPORT = _shell_transport_command(APPROVED_COMMAND)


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
    # Mirrors what a real transcript replay contains: the gateway only ever
    # stores/re-validates the shell-transport-wrapped form (see
    # _injected_approved_test_check), never the bare approved command text.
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
                            "input": {"command": _shell_transport_command(command)},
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
        arguments = json.dumps({})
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


def test_model_facing_bash_schema_and_prompt_exclude_the_command() -> None:
    settings = _settings()
    payload = _payload(_request(), settings, stream=False)
    system_message = payload["messages"][0]["content"]
    bash = next(t for t in payload["tools"] if t["function"]["name"] == "Bash")
    assert bash["function"]["parameters"] == {
        "type": "object",
        "properties": {},
        "additionalProperties": False,
    }
    assert APPROVED_COMMAND not in system_message
    assert str(settings.coding_max_test_invocations) in system_message


# --- exact-match enforcement (response side, via _parse_non_stream) ----


def test_empty_model_arguments_inject_the_exact_trusted_command() -> None:
    settings = _settings()
    response = _parse_non_stream(
        _native_response(message={"content": "", "tool_calls": [_native_call()]}),
        _request(),
        settings,
    )
    assert response.stop_reason == "tool_use"
    assert response.content[0].name == "Bash"
    assert response.content[0].input == {"command": APPROVED_COMMAND_TRANSPORT}
    assert response.content[0].id == "native_bash_1"


def test_second_empty_request_injects_the_identical_trusted_command() -> None:
    settings = _settings()
    request = _request(messages=_bash_round_messages([APPROVED_COMMAND]))
    response = _parse_non_stream(
        _native_response(
            message={"content": "", "tool_calls": [_native_call(tool_id="native_bash_2")]}
        ),
        request,
        settings,
    )
    assert response.content[0].input == {"command": APPROVED_COMMAND_TRANSPORT}


def test_model_history_redacts_the_injected_command() -> None:
    settings = _settings()
    payload = _payload(
        _request(messages=_bash_round_messages([APPROVED_COMMAND])), settings, stream=False
    )
    assistant = next(
        message
        for message in payload["messages"]
        if message.get("role") == "assistant" and message.get("tool_calls")
    )
    assert assistant["tool_calls"][0]["function"]["arguments"] == "{}"
    assert APPROVED_COMMAND not in json.dumps(payload["messages"])


def test_one_valid_native_call_with_narration_is_accepted_and_nonexecutable() -> None:
    settings = _settings()
    response = _parse_non_stream(
        _native_response(
            message={
                "content": "I will run the approved test now.",
                "tool_calls": [_native_call()],
            }
        ),
        _request(),
        settings,
    )
    assert len(response.content) == 1
    assert response.content[0].input == {"command": APPROVED_COMMAND_TRANSPORT}


def test_invalid_native_call_with_narration_is_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="empty arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "I will run it.",
                    "tool_calls": [_native_call(arguments=json.dumps({"command": "echo nope"}))],
                }
            ),
            _request(),
            settings,
        )


def test_prose_resembling_tool_json_remains_text_only() -> None:
    settings = _settings()
    prose = '{"tool_calls":[{"name":"Bash","arguments":{}}]}'
    response = _parse_non_stream(
        _native_response(message={"content": prose}, finish_reason="stop"),
        _request(),
        settings,
    )
    assert response.stop_reason == "end_turn"
    assert response.content[0].text == prose


def test_model_description_or_command_fields_are_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="empty arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(
                            arguments=json.dumps(
                                {"description": "Run the focused test"}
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
def test_model_cannot_supply_or_append_command_text(tampered_command: str) -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="empty arguments"):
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


def test_execution_affecting_extra_field_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="empty arguments"):
        _parse_non_stream(
            _native_response(
                message={
                    "content": "",
                    "tool_calls": [
                        _native_call(
                            arguments=json.dumps(
                                {"timeout": 5000}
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


def test_another_session_cannot_inherit_the_command() -> None:
    other_command = "python -m pytest services/other/tests/test_x.py -q"
    other_session_settings = _settings(coding_approved_test_command=other_command)
    response = _parse_non_stream(
        _native_response(message={"content": "", "tool_calls": [_native_call()]}),
        _request(),
        other_session_settings,
    )
    assert response.content[0].input == {"command": _shell_transport_command(other_command)}
    with pytest.raises(ProviderInputError, match="invalid Bash call"):
        _payload(
            _request(messages=_bash_round_messages([APPROVED_COMMAND])),
            other_session_settings,
            stream=False,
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


def test_nonempty_model_arguments_with_nonstring_command_are_rejected() -> None:
    settings = _settings()
    with pytest.raises(ProviderParseError, match="empty arguments"):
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
                message={"content": "I will run both.", "tool_calls": [_native_call(), edit_call]}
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
                    "input": {"command": APPROVED_COMMAND_TRANSPORT},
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


# --- shell transport wrapping (Windows backslash / space / quote safety) --
#
# A live qualification proved that Claude Code's Bash tool parses `command`
# as POSIX shell syntax (observed: Git for Windows' bash.exe). An unquoted
# Windows path is corrupted by bash's own backslash-escape handling before
# python.exe is ever reached -- this happened even though the gateway had
# injected the exact, unmodified approved command. _shell_transport_command
# fixes this by delegating the untouched command to native cmd.exe via a
# single POSIX-single-quoted argument, verified directly against the actual
# bash.exe/cmd.exe pair on the target host.


def test_transport_preserves_windows_backslash_paths() -> None:
    command = (
        r"C:\Users\nicki\Projects\life-harness\services\ai-gateway\.venv"
        r"\Scripts\python.exe -m pytest services/ai-gateway/tests/test_dogfood_math.py -q"
    )
    wrapped = _shell_transport_command(command)
    assert wrapped == f"cmd.exe //c '{command}'"
    # No backslash is ever touched -- this is a pure quote-wrap, not a
    # lossy global backslash replacement.
    assert wrapped.count("\\") == command.count("\\")


def test_transport_preserves_spaces_in_paths() -> None:
    command = (
        r'"C:\Program Files\Python312\python.exe" -m pytest '
        r'"tests/has spaces/test_x.py" -q'
    )
    wrapped = _shell_transport_command(command)
    assert wrapped == f"cmd.exe //c '{command}'"


def test_transport_preserves_quoted_arguments_and_flags() -> None:
    command = (
        r'C:\tools\python.exe -m pytest services/ai-gateway/tests/test_x.py '
        r'-k "not slow" --maxfail=1 -q'
    )
    wrapped = _shell_transport_command(command)
    assert wrapped == f"cmd.exe //c '{command}'"


def test_transport_preserves_relative_pytest_target_paths() -> None:
    command = "python -m pytest services/ai-gateway/tests/test_specific_file.py -q"
    wrapped = _shell_transport_command(command)
    assert wrapped == (
        "cmd.exe //c 'python -m pytest "
        "services/ai-gateway/tests/test_specific_file.py -q'"
    )


def test_transport_escapes_an_embedded_single_quote() -> None:
    command = "echo it's a test"
    wrapped = _shell_transport_command(command)
    assert wrapped == "cmd.exe //c 'echo it'\\''s a test'"


def test_transport_form_is_deterministic() -> None:
    assert _shell_transport_command(APPROVED_COMMAND) == _shell_transport_command(
        APPROVED_COMMAND
    )


def test_repeated_invocation_injects_the_same_transport_command_both_times() -> None:
    settings = _settings()
    first = _parse_non_stream(
        _native_response(message={"content": "", "tool_calls": [_native_call()]}),
        _request(),
        settings,
    )
    request = _request(messages=_bash_round_messages([APPROVED_COMMAND]))
    second = _parse_non_stream(
        _native_response(
            message={"content": "", "tool_calls": [_native_call(tool_id="native_bash_2")]}
        ),
        request,
        settings,
    )
    assert first.content[0].input == second.content[0].input == {
        "command": APPROVED_COMMAND_TRANSPORT
    }


def test_configured_approved_command_in_settings_is_never_mutated_by_wrapping() -> None:
    # The controller-owned Settings value (what launcher evidence such as
    # session-config.json records) stays exactly what the operator
    # configured; only the injected tool_use argument is ever transformed.
    settings = _settings()
    _parse_non_stream(
        _native_response(message={"content": "", "tool_calls": [_native_call()]}),
        _request(),
        settings,
    )
    assert settings.coding_approved_test_command == APPROVED_COMMAND
    assert settings.coding_approved_test_command != APPROVED_COMMAND_TRANSPORT
