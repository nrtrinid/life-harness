"""Deterministic tests for the evaluation-only thinking-mode switch.

``OpenVinoBackend.generate_chat_eval`` is not wired into any production
endpoint or provider. It exists solely for the Qwen3-14B thinking-mode
benchmark and must default to ``enable_thinking=False`` — identical to every
production generation path — so that no existing behavior changes.

No GPU is required: ``ChatHistory`` is a plain data structure, and the real
pipeline call (``_run_generate``) is monkeypatched out.
"""

from __future__ import annotations

import inspect

import pytest

pytest.importorskip("openvino_genai")

from app.backends.openvino_backend import OpenVinoBackend
from app.config import Settings


def make_backend() -> OpenVinoBackend:
    backend = OpenVinoBackend(Settings.from_env())
    backend._pipeline = object()  # bypass ensure_ready's "not loaded" check
    return backend


def test_default_disables_thinking_matching_production():
    backend = make_backend()
    captured = {}

    def fake_run_generate(chat_history, config):
        captured["extra_context"] = chat_history.get_extra_context()
        captured["messages"] = chat_history.get_messages()
        return "4"

    backend.ensure_ready = lambda: None  # type: ignore[method-assign]
    backend._run_generate = fake_run_generate  # type: ignore[method-assign]

    result = backend.generate_chat_eval(system="sys", history=[], message="What is 2+2?")

    assert result == "4"
    assert captured["extra_context"]["enable_thinking"] is False


def test_explicit_enable_thinking_true_is_honored():
    backend = make_backend()
    captured = {}

    def fake_run_generate(chat_history, config):
        captured["extra_context"] = chat_history.get_extra_context()
        return "reasoning text"

    backend.ensure_ready = lambda: None  # type: ignore[method-assign]
    backend._run_generate = fake_run_generate  # type: ignore[method-assign]

    backend.generate_chat_eval(
        system="sys", history=[], message="What is 2+2?", enable_thinking=True
    )

    assert captured["extra_context"]["enable_thinking"] is True


def test_history_and_message_roles_are_preserved():
    from app.models import ChatRole, ConversationTurn

    backend = make_backend()
    captured = {}

    def fake_run_generate(chat_history, config):
        captured["messages"] = chat_history.get_messages()
        return "ok"

    backend.ensure_ready = lambda: None  # type: ignore[method-assign]
    backend._run_generate = fake_run_generate  # type: ignore[method-assign]

    history = [
        ConversationTurn(role=ChatRole.user, content="rule: be terse"),
        ConversationTurn(role=ChatRole.assistant, content="OK"),
    ]
    backend.generate_chat_eval(system="sys", history=history, message="go")

    roles = [m["role"] for m in captured["messages"]]
    assert roles == ["system", "user", "assistant", "user"]


def test_generate_chat_eval_is_not_reachable_from_any_production_endpoint():
    """The eval-only switch must never be wired into a real request path."""
    import app.coding_chat as coding_chat
    import app.coding_stream as coding_stream
    import app.main as main

    for module in (coding_chat, coding_stream, main):
        source = inspect.getsource(module)
        assert "generate_chat_eval" not in source, (
            f"{module.__name__} must not call the evaluation-only thinking switch"
        )


def test_generate_chat_and_generate_chat_with_tools_still_default_thinking_off():
    """Existing production methods are untouched: still hardcode enable_thinking=False."""
    source = inspect.getsource(OpenVinoBackend._build_chat_history)
    assert '"enable_thinking": False' in source
