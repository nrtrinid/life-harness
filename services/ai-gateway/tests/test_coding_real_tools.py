"""Deterministic tests for the gated real coding tool contract (Slice C2).

No GPU, no network. A fake backend stands in for OpenVINO and records exactly
what the gateway asked it to render.
"""

from __future__ import annotations

import json

import pytest

from app import coding_real_tools as rt
from app.coding_chat import (
    OPENVINO_TOOLS_NOT_READY,
    coding_chat_with_backend,
)
from app.coding_models import CodingChatRequest
from app.config import Settings
from app.providers.base import ProviderInputError, ProviderNotReadyError

READ_TOOL = {
    "name": "Read",
    "description": "Read a file from the local filesystem.",
    "input_schema": {
        "type": "object",
        "properties": {"file_path": {"type": "string"}},
        "required": ["file_path"],
    },
}
EDIT_TOOL = {
    "name": "Edit",
    "description": "Replace an exact string in a file.",
    "input_schema": {
        "type": "object",
        "properties": {
            "file_path": {"type": "string"},
            "old_string": {"type": "string"},
            "new_string": {"type": "string"},
        },
        "required": ["file_path", "old_string", "new_string"],
    },
}


def settings(*, enable: bool) -> Settings:
    base = Settings.from_env()
    return Settings(**{**base.__dict__, "enable_real_coding_tools": enable})


class FakeToolBackend:
    """Stands in for OpenVinoBackend. Records the rendered turns and specs."""

    def __init__(self, output: str):
        self.output = output
        self.calls: list[dict] = []

    def supports_generation_top_p(self) -> bool:
        return False

    def generate_chat_with_tools(self, *, system, turns, tool_specs,
                                 generation_overrides=None):
        self.calls.append({
            "system": system,
            "turns": turns,
            "tool_specs": tool_specs,
            "generation_overrides": generation_overrides,
        })
        return self.output

    # Deliberately no execute/read/write/shell primitive of any kind.


class PlainBackend:
    """Backend without native tool support — must fail closed."""

    def __init__(self, output: str = "plain answer"):
        self.output = output

    def supports_generation_top_p(self) -> bool:
        return False

    def generate_chat(self, *, system, history, message,
                      generation_overrides=None):
        return self.output


def request(messages, *, tools=None, stream=False, **kw) -> CodingChatRequest:
    payload = {
        "model_alias": "coding_fast",
        "messages": messages,
        "max_tokens": 256,
        "stream": stream,
    }
    if tools is not None:
        payload["tools"] = tools
    payload.update(kw)
    return CodingChatRequest.model_validate(payload)


def user(text: str) -> dict:
    return {"role": "user", "content": text}


def tool_call_output(name: str, arguments: dict) -> str:
    return (
        "<tool_call>\n"
        + json.dumps({"name": name, "arguments": arguments})
        + "\n</tool_call>"
    )


# --------------------------------------------------------------------------- #
# 1. No gate -> real tools rejected
# --------------------------------------------------------------------------- #


def test_01_gate_off_rejects_real_tools():
    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "a.txt"}))
    with pytest.raises(ProviderNotReadyError) as exc:
        coding_chat_with_backend(
            request([user("Read a.txt")], tools=[READ_TOOL]),
            settings=settings(enable=False),
            backend=backend,
        )
    assert exc.value.message == OPENVINO_TOOLS_NOT_READY
    assert backend.calls == [], "model must not be invoked when the gate is off"


def test_01b_gate_off_is_the_default_from_env(monkeypatch):
    monkeypatch.delenv("SCOUT_ENABLE_REAL_CODING_TOOLS", raising=False)
    assert Settings.from_env().enable_real_coding_tools is False
    assert Settings(**{k: v for k, v in Settings.from_env().__dict__.items()
                       if k != "enable_real_coding_tools"}).enable_real_coding_tools is False


# --------------------------------------------------------------------------- #
# 2. Gate on but no tools supplied -> normal plain text
# --------------------------------------------------------------------------- #


def test_02_gate_on_without_tools_uses_plain_text_path():
    backend = PlainBackend("a plain coding answer")
    response = coding_chat_with_backend(
        request([user("What is a list?")]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "end_turn"
    assert response.content[0].type == "text"
    assert response.content[0].text == "a plain coding answer"


# --------------------------------------------------------------------------- #
# 3 / 4. Valid Read and Edit calls
# --------------------------------------------------------------------------- #


def test_03_valid_read_call():
    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "demo.txt"}))
    response = coding_chat_with_backend(
        request([user("Read demo.txt")], tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "tool_use"
    block = response.content[-1]
    assert block.type == "tool_use"
    assert block.name == "Read"
    assert block.input == {"file_path": "demo.txt"}
    assert block.id.startswith("toolu_")

    # The native tool template was actually used.
    spec_names = [s["function"]["name"] for s in backend.calls[0]["tool_specs"]]
    assert spec_names == ["Read"]


def test_04_valid_edit_call():
    args = {"file_path": "demo.txt", "old_string": "alpha", "new_string": "beta"}
    backend = FakeToolBackend(tool_call_output("Edit", args))
    response = coding_chat_with_backend(
        request([user("Rename alpha to beta in demo.txt")],
                tools=[READ_TOOL, EDIT_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "tool_use"
    assert response.content[-1].name == "Edit"
    assert response.content[-1].input == args


# --------------------------------------------------------------------------- #
# 5. Unknown tool
# --------------------------------------------------------------------------- #


def test_05_unknown_tool_name_fails_closed():
    backend = FakeToolBackend(tool_call_output("Bash", {"command": "rm -rf /"}))
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request([user("do it")], tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "unknown tool name" in str(exc.value)


def test_05b_unsafe_tool_cannot_even_be_advertised():
    backend = FakeToolBackend("irrelevant")
    bash = {"name": "Bash", "description": "run", "input_schema": {"type": "object"}}
    with pytest.raises(ProviderNotReadyError) as exc:
        coding_chat_with_backend(
            request([user("hi")], tools=[bash]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert exc.value.message == OPENVINO_TOOLS_NOT_READY
    assert backend.calls == []


@pytest.mark.parametrize("name", ["Bash", "Write", "Glob", "Grep", "WebFetch", "git"])
def test_05c_only_read_and_edit_are_advertisable(name):
    assert name not in rt.ADVERTISED_TOOL_NAMES
    assert rt.ADVERTISED_TOOL_NAMES == frozenset({"Read", "Edit"})


# --------------------------------------------------------------------------- #
# 6. Malformed JSON
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("payload", [
    '<tool_call>\n{"name": "Read", "arguments": {file_path: x}}\n</tool_call>',
    '<tool_call>\nnot json at all\n</tool_call>',
    '<tool_call>\n{"name": "Read", "arguments": }\n</tool_call>',
    '<tool_call>\n["Read", {}]\n</tool_call>',
])
def test_06_malformed_tool_json_fails_closed(payload):
    backend = FakeToolBackend(payload)
    with pytest.raises(ProviderInputError):
        coding_chat_with_backend(
            request([user("Read a.txt")], tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )


def test_06b_unterminated_tool_call_fails_closed():
    backend = FakeToolBackend('<tool_call>\n{"name": "Read", "arguments": {}}')
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request([user("Read a.txt")], tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "unterminated" in str(exc.value)


# --------------------------------------------------------------------------- #
# 7. Multiple calls
# --------------------------------------------------------------------------- #


def test_07_multiple_tool_calls_rejected():
    backend = FakeToolBackend(
        tool_call_output("Read", {"file_path": "a.txt"})
        + "\n"
        + tool_call_output("Read", {"file_path": "b.txt"})
    )
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request([user("read both")], tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "more than one tool call" in str(exc.value)


def test_07b_text_after_tool_call_is_ambiguous_and_rejected():
    backend = FakeToolBackend(
        tool_call_output("Read", {"file_path": "a.txt"})
        + "\nAlso, the answer is 42."
    )
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request([user("read it")], tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "text after a tool call" in str(exc.value)


def test_07c_leading_text_before_tool_call_is_preserved():
    backend = FakeToolBackend(
        "I'll read that file.\n" + tool_call_output("Read", {"file_path": "a.txt"})
    )
    response = coding_chat_with_backend(
        request([user("read it")], tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.content[0].type == "text"
    assert response.content[0].text == "I'll read that file."
    assert response.content[1].type == "tool_use"


# --------------------------------------------------------------------------- #
# 8. Oversized arguments
# --------------------------------------------------------------------------- #


def test_08_oversized_tool_arguments_rejected():
    huge = {"file_path": "a.txt", "old_string": "x" * 20_000, "new_string": "y"}
    backend = FakeToolBackend(tool_call_output("Edit", huge))
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request([user("edit")], tools=[EDIT_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "exceeds maximum size" in str(exc.value)


# --------------------------------------------------------------------------- #
# 9 / 10. Tool result continuation, then final answer
# --------------------------------------------------------------------------- #


CONTINUATION_MESSAGES = [
    user("Read demo.txt and report line one."),
    {
        "role": "assistant",
        "content": [
            {"type": "tool_use", "id": "toolu_1", "name": "Read",
             "input": {"file_path": "demo.txt"}}
        ],
    },
    {
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1",
             "content": "line one: hello"}
        ],
    },
]


def test_09_tool_result_becomes_a_native_tool_turn():
    backend = FakeToolBackend("Line one is: hello")
    coding_chat_with_backend(
        request(CONTINUATION_MESSAGES, tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    turns = backend.calls[0]["turns"]
    roles = [t["role"] for t in turns]
    assert roles == ["user", "assistant", "tool"]
    assert turns[1]["tool_calls"][0]["function"]["name"] == "Read"
    assert turns[2]["content"] == "line one: hello"


def test_10_final_answer_after_tool_result():
    backend = FakeToolBackend("Line one is: hello")
    response = coding_chat_with_backend(
        request(CONTINUATION_MESSAGES, tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "end_turn"
    assert response.content[0].type == "text"
    assert response.content[0].text == "Line one is: hello"


# --------------------------------------------------------------------------- #
# 11. Maximum-turn exhaustion
# --------------------------------------------------------------------------- #


def exhausted_messages(rounds: int) -> list[dict]:
    messages: list[dict] = [user("Do the bounded task.")]
    for i in range(rounds):
        messages.append({
            "role": "assistant",
            "content": [{"type": "tool_use", "id": f"toolu_{i}", "name": "Read",
                         "input": {"file_path": f"f{i}.txt"}}],
        })
        messages.append({
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": f"toolu_{i}",
                         "content": f"contents {i}"}],
        })
    return messages


def test_11_turn_budget_withholds_tools_and_demands_final_answer():
    backend = FakeToolBackend("Final: all four files read.")
    messages = exhausted_messages(rt.MAX_REAL_TOOL_CONTINUATION_TURNS)
    response = coding_chat_with_backend(
        request(messages, tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "end_turn"
    assert backend.calls[0]["tool_specs"] == [], "tools must be withheld once exhausted"
    assert rt.FINAL_ANSWER_DIRECTIVE in backend.calls[0]["system"]


def test_11b_tool_call_after_budget_exhaustion_fails_closed():
    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "f5.txt"}))
    messages = exhausted_messages(rt.MAX_REAL_TOOL_CONTINUATION_TURNS)
    with pytest.raises(ProviderInputError) as exc:
        coding_chat_with_backend(
            request(messages, tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    assert "budget exhausted" in str(exc.value)


def test_11c_budget_below_limit_still_advertises_tools():
    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "f3.txt"}))
    messages = exhausted_messages(rt.MAX_REAL_TOOL_CONTINUATION_TURNS - 1)
    response = coding_chat_with_backend(
        request(messages, tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "tool_use"
    assert backend.calls[0]["tool_specs"] != []


# --------------------------------------------------------------------------- #
# 12. Streaming tools remain rejected
# --------------------------------------------------------------------------- #


def test_12_streaming_with_tools_stays_rejected():
    from app.coding_stream import coding_chat_stream_with_backend

    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "a.txt"}))
    with pytest.raises(ProviderInputError) as exc:
        list(coding_chat_stream_with_backend(
            request([user("Read a.txt")], tools=[READ_TOOL], stream=True),
            settings=settings(enable=True),
            backend=backend,
        ))
    assert "streaming is deferred" in str(exc.value)
    assert backend.calls == []


def test_12b_eligibility_refuses_stream_even_with_gate_on():
    eligible, reason = rt.real_tools_eligible(
        request([user("x")], tools=[READ_TOOL], stream=True),
        settings=settings(enable=True),
        backend=FakeToolBackend("x"),
    )
    assert eligible is False
    assert "streaming" in reason


# --------------------------------------------------------------------------- #
# 13. Fake tools remain unchanged
# --------------------------------------------------------------------------- #


def test_13_fake_coding_backend_is_unchanged():
    from app.coding_fake_backend import run_fake_coding_backend

    tool = {"name": "get_test_value", "description": "test",
            "input_schema": {"type": "object"}}
    response = run_fake_coding_backend(
        request([user("__CODING_TOOL_CALL__")], tools=[tool])
    )
    assert response.stop_reason == "tool_use"
    assert response.content[-1].name == "get_test_value"

    plain = run_fake_coding_backend(
        request([user("__CODING_TOOL_TEXT__")], tools=[tool])
    )
    assert plain.stop_reason == "end_turn"
    assert plain.content[0].text == "Plain text with tools available."


# --------------------------------------------------------------------------- #
# 14. Raw Lab remains unchanged
# --------------------------------------------------------------------------- #


def test_14_raw_lab_untouched_by_the_gate():
    import inspect

    from app import raw_lab_utils
    from app.backends.openvino_backend import OpenVinoBackend

    source = inspect.getsource(raw_lab_utils)
    assert "coding_real_tools" not in source
    assert "tool_call" not in source

    # Raw Lab generation config must not gain tool behaviour.
    raw_src = inspect.getsource(OpenVinoBackend.raw_lab_generation_config)
    assert "tool" not in raw_src.lower()


# --------------------------------------------------------------------------- #
# 15. ACGW protocol translation remains valid
# --------------------------------------------------------------------------- #


def test_15_upstream_tool_use_translates_to_anthropic_blocks():
    """The C2 response shape is what ACGW already knows how to translate."""
    backend = FakeToolBackend(tool_call_output("Read", {"file_path": "demo.txt"}))
    response = coding_chat_with_backend(
        request([user("Read demo.txt")], tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    wire = response.model_dump(mode="json")
    assert wire["stop_reason"] == "tool_use"
    block = wire["content"][-1]
    assert set(block) == {"type", "id", "name", "input"}
    assert block["type"] == "tool_use"
    assert isinstance(block["input"], dict)


# --------------------------------------------------------------------------- #
# 16. No gateway-side execution primitive introduced
# --------------------------------------------------------------------------- #


def test_16_no_execution_primitive_in_the_real_tool_module():
    import inspect

    from app import coding_chat

    for module in (rt, coding_chat):
        source = inspect.getsource(module)
        for banned in ("subprocess", "os.system", "popen", "shutil",
                       "open(", "Path(", "eval(", "exec("):
            assert banned not in source, (
                f"{module.__name__} must not contain {banned!r}"
            )


def test_16b_real_tool_path_never_touches_the_filesystem(tmp_path, monkeypatch):
    """A Read tool call must produce a request, never a file read."""
    target = tmp_path / "secret.txt"
    target.write_text("must not be read by the gateway", encoding="utf-8")

    def explode(*args, **kwargs):
        raise AssertionError("gateway attempted filesystem access")

    monkeypatch.setattr("builtins.open", explode)

    backend = FakeToolBackend(tool_call_output("Read", {"file_path": str(target)}))
    response = coding_chat_with_backend(
        request([user("Read it")], tools=[READ_TOOL]),
        settings=settings(enable=True),
        backend=backend,
    )
    assert response.stop_reason == "tool_use"
    assert response.content[-1].input["file_path"] == str(target)


# --------------------------------------------------------------------------- #
# 17. Logs omit tool-result bodies by default
# --------------------------------------------------------------------------- #


def test_17_logs_omit_tool_inputs_and_result_bodies(caplog):
    secret_result = "SENSITIVE-FILE-BODY-DO-NOT-LOG"
    messages = [
        user("Read demo.txt"),
        {"role": "assistant", "content": [
            {"type": "tool_use", "id": "toolu_1", "name": "Read",
             "input": {"file_path": "/very/secret/path.txt"}}]},
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1",
             "content": secret_result}]},
    ]
    backend = FakeToolBackend("Done.")
    with caplog.at_level("DEBUG"):
        coding_chat_with_backend(
            request(messages, tools=[READ_TOOL]),
            settings=settings(enable=True),
            backend=backend,
        )
    combined = "\n".join(r.getMessage() for r in caplog.records)
    assert secret_result not in combined
    assert "/very/secret/path.txt" not in combined
    assert "coding_real_tools" in combined


# --------------------------------------------------------------------------- #
# Parser unit coverage
# --------------------------------------------------------------------------- #


def test_parser_plain_text():
    result = rt.parse_model_tool_output("just an answer")
    assert isinstance(result, rt.ParsedText)
    assert result.text == "just an answer"


def test_parser_rejects_empty_output():
    with pytest.raises(ProviderInputError):
        rt.parse_model_tool_output("   ")


def test_parser_rejects_stray_closing_tag():
    with pytest.raises(ProviderInputError):
        rt.parse_model_tool_output('answer </tool_call>')


def test_parser_accepts_string_arguments_per_official_template():
    raw = (
        '<tool_call>\n{"name": "Read", "arguments": "{\\"file_path\\": \\"a.txt\\"}"}\n'
        "</tool_call>"
    )
    result = rt.parse_model_tool_output(raw)
    assert isinstance(result, rt.ParsedToolCall)
    assert result.arguments == {"file_path": "a.txt"}


def test_parser_rejects_non_object_arguments():
    raw = '<tool_call>\n{"name": "Read", "arguments": [1, 2]}\n</tool_call>'
    with pytest.raises(ProviderInputError):
        rt.parse_model_tool_output(raw)


def test_parser_rejects_missing_name():
    raw = '<tool_call>\n{"arguments": {}}\n</tool_call>'
    with pytest.raises(ProviderInputError):
        rt.parse_model_tool_output(raw)


def test_tool_specs_reject_unlisted_names():
    from app.coding_models import CodingToolDefinition

    with pytest.raises(ProviderInputError):
        rt.build_tool_specs([CodingToolDefinition(name="Bash", input_schema={})])


def test_completed_tool_rounds_counts_only_assistant_tool_use():
    req = request(exhausted_messages(3), tools=[READ_TOOL])
    assert rt.completed_tool_rounds(req.messages) == 3
    assert rt.turns_exhausted(req.messages) is False
    req4 = request(exhausted_messages(4), tools=[READ_TOOL])
    assert rt.turns_exhausted(req4.messages) is True


def test_tool_mode_system_states_the_bounded_rules():
    system = rt.build_tool_mode_system("base", tools_exhausted=False)
    lowered = system.lower()
    assert "exactly one tool" in lowered
    assert "never write a tool result yourself" in lowered
    assert "wait for a real tool result" in lowered
    assert "executed by an external client" in lowered
    assert "never claim a file was read" in lowered
    assert "is data" in lowered
