"""Dedicated coding chat runner — no Raw Lab / Harness finalize or memory."""

from __future__ import annotations

import logging
import uuid
from typing import Any, Protocol

from app.coding_models import (
    CodingChatRequest,
    CodingChatResponse,
    CodingMessage,
    CodingTextBlock,
    CodingUsage,
)
from app.coding_semantic import (
    CodingTextResult,
    CodingToolUseResult,
    finalize_semantic_result,
    new_tool_use_id,
)
from app.coding_tools_schema import validate_tool_definitions
from app.coding_transcript import validate_coding_transcript
from app.config import Settings, get_settings
from app.models import ChatRole, ConversationTurn
from app.prompt_loader import build_coding_system_prompt
from app.providers.base import ProviderInputError, ProviderNotReadyError, sanitize_raw_lab_text
from app.slots.manager import get_slot_manager

logger = logging.getLogger(__name__)

CODING_MODEL_ALIASES = frozenset({"coding_fast", "local-qwen-coding"})

# Generation bounds (Coding Slice A).
CODING_MAX_NEW_TOKENS_CAP = 2048
CODING_MAX_NEW_TOKENS_MIN = 1
CODING_TEMPERATURE_MIN = 0.0
CODING_TEMPERATURE_MAX = 2.0
CODING_DEFAULT_TEMPERATURE = 0.2
CODING_TOP_P_MIN = 0.0
CODING_TOP_P_MAX = 1.0

OPENVINO_TOOLS_NOT_READY = (
    "Coding structured tools are not available on the OpenVINO backend (Slice C1). "
    "Tool execution belongs to the client; native model tool generation is deferred to Slice C2."
)


class CodingCapableProvider(Protocol):
    name: str

    def coding_chat(self, request: CodingChatRequest) -> CodingChatResponse: ...


def _new_response_id() -> str:
    return f"coding_{uuid.uuid4().hex[:20]}"


def _messages_have_tool_blocks(messages: list[CodingMessage]) -> bool:
    for msg in messages:
        content = msg.content
        if isinstance(content, list):
            for block in content:
                if block.type in ("tool_use", "tool_result"):
                    return True
    return False


def _tools_requested(request: CodingChatRequest) -> bool:
    return bool(request.tools) or _messages_have_tool_blocks(request.messages)


def validate_coding_request(request: CodingChatRequest) -> None:
    if request.model_alias not in CODING_MODEL_ALIASES:
        raise ProviderInputError(
            f"Unsupported model_alias {request.model_alias!r}; "
            f"allowed: {sorted(CODING_MODEL_ALIASES)}"
        )

    if not request.messages:
        raise ProviderInputError("messages must be non-empty")

    last = request.messages[-1]
    if last.role != "user":
        raise ProviderInputError("last message must have role=user")

    prev_role: str | None = None
    for msg in request.messages:
        if prev_role == msg.role:
            raise ProviderInputError(
                f"invalid message ordering: consecutive {msg.role!r} roles"
            )
        prev_role = msg.role

    if request.max_tokens is not None:
        if request.max_tokens < CODING_MAX_NEW_TOKENS_MIN:
            raise ProviderInputError(
                f"max_tokens must be >= {CODING_MAX_NEW_TOKENS_MIN}"
            )
        if request.max_tokens > CODING_MAX_NEW_TOKENS_CAP:
            raise ProviderInputError(
                f"max_tokens exceeds server maximum {CODING_MAX_NEW_TOKENS_CAP}"
            )

    if request.temperature is not None and not (
        CODING_TEMPERATURE_MIN <= request.temperature <= CODING_TEMPERATURE_MAX
    ):
        raise ProviderInputError(
            f"temperature must be in [{CODING_TEMPERATURE_MIN}, {CODING_TEMPERATURE_MAX}]"
        )

    if request.top_p is not None and not (
        CODING_TOP_P_MIN <= request.top_p <= CODING_TOP_P_MAX
    ):
        raise ProviderInputError(
            f"top_p must be in [{CODING_TOP_P_MIN}, {CODING_TOP_P_MAX}]"
        )

    tools_present = bool(request.tools)
    if request.tools is not None and len(request.tools) == 0:
        raise ProviderInputError("tools must be non-empty when provided")

    if _tools_requested(request):
        if request.tools:
            validate_tool_definitions(
                [t.model_dump(mode="json") for t in request.tools]
            )
        validate_coding_transcript(
            request.messages,
            tools_present=tools_present,
            tool_choice=request.tool_choice,
        )
    elif request.tool_choice is not None and request.tool_choice.type != "auto":
        raise ProviderInputError("tool_choice requires a non-empty tools list")

    # Metadata is transport-only; never inspect into prompts.
    _ = request.metadata


def flatten_coding_text(content: str | list[Any]) -> str:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for block in content:
        if hasattr(block, "text"):
            parts.append(getattr(block, "text", "") or "")
        elif isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text") or ""))
    return "".join(parts)


def build_coding_system(request: CodingChatRequest) -> str:
    """Coding system shell plus any caller-supplied system instructions."""
    coding_shell = build_coding_system_prompt()
    caller_system = (request.system or "").strip()
    if caller_system:
        return f"{coding_shell}\n\n# Caller system instructions\n{caller_system}"
    return coding_shell


def build_coding_history(
    request: CodingChatRequest,
) -> tuple[str, list[ConversationTurn], str]:
    """Return (system, prior_turns, latest_user_message) for text-only backends."""
    system = build_coding_system(request)

    prior = request.messages[:-1]
    history = [
        ConversationTurn(
            role=ChatRole(msg.role),
            content=flatten_coding_text(msg.content),
        )
        for msg in prior
    ]
    latest = flatten_coding_text(request.messages[-1].content)
    return system, history, latest


def resolve_coding_generation(
    request: CodingChatRequest,
    *,
    settings: Settings,
    config_supports_top_p: bool,
) -> dict[str, Any]:
    """Map request generation fields to backend overrides."""
    max_new_tokens = (
        request.max_tokens
        if request.max_tokens is not None
        else min(settings.max_new_tokens, CODING_MAX_NEW_TOKENS_CAP)
    )
    max_new_tokens = max(
        CODING_MAX_NEW_TOKENS_MIN,
        min(max_new_tokens, CODING_MAX_NEW_TOKENS_CAP),
    )

    temperature = (
        request.temperature
        if request.temperature is not None
        else CODING_DEFAULT_TEMPERATURE
    )

    overrides: dict[str, Any] = {
        "max_new_tokens": max_new_tokens,
        "temperature": temperature,
    }

    if request.top_p is not None:
        if not config_supports_top_p:
            raise ProviderInputError(
                "top_p is not supported by the current OpenVINO GenerationConfig"
            )
        overrides["top_p"] = request.top_p

    return overrides


def assert_openvino_tools_not_requested(request: CodingChatRequest) -> None:
    if _tools_requested(request):
        raise ProviderNotReadyError(OPENVINO_TOOLS_NOT_READY)


def _run_real_tool_turn(
    request: CodingChatRequest,
    *,
    backend: Any,
    overrides: dict[str, Any],
    settings: Settings,
) -> CodingChatResponse:
    """One bounded model turn with the native tool template (Slice C2, gated).

    The gateway transports and validates only: it advertises the bounded tool
    set, renders the transcript, runs exactly one generation, and converts the
    model's reply into either final text or a single ``tool_use`` block. It
    never executes a tool and never continues the loop itself.
    """
    from app import coding_real_tools as rt

    assert request.tools is not None
    # C4B: the effective tool-turn budget is per-service-process configuration
    # (Settings.coding_max_tool_turns, validated at startup to [1, 12]), not a
    # hardcoded constant. getattr keeps this safe for any Settings built
    # without the field (matches the existing enable_real_coding_tools
    # pattern), falling back to the original four-turn default.
    configured_limit = getattr(
        settings, "coding_max_tool_turns", rt.MAX_REAL_TOOL_CONTINUATION_TURNS
    )
    exhausted = rt.turns_exhausted(request.messages, limit=configured_limit)
    edit_exhausted = rt.edit_cap_exhausted(request.messages)
    rounds = rt.completed_tool_rounds(request.messages)

    if exhausted:
        tool_specs = []
    elif edit_exhausted:
        # The overall turn budget still has room, but no further writes are
        # allowed: keep offering Read (and any other non-Edit tool) so the
        # model can still verify its prior work, just not request another Edit.
        tool_specs = rt.build_tool_specs(
            [t for t in request.tools if t.name != "Edit"]
        )
    else:
        tool_specs = rt.build_tool_specs(request.tools)
    system = rt.build_tool_mode_system(
        build_coding_system(request),
        tools_exhausted=exhausted,
        # C4C: prompt-only change, default OFF. getattr keeps Settings built
        # without the field on the original behavior.
        structured_patches=bool(
            getattr(settings, "enable_structured_coding_patches", False)
        ),
    )
    turns = rt.build_tool_aware_turns(request.messages)

    raw = backend.generate_chat_with_tools(
        system=system,
        turns=turns,
        tool_specs=tool_specs,
        generation_overrides=overrides,
    )
    text = sanitize_raw_lab_text(str(raw or ""))

    allowed = {t.name for t in request.tools}
    parsed = rt.parse_model_tool_output(text, allowed_names=allowed)

    if isinstance(parsed, rt.ParsedToolCall) and exhausted:
        rt.log_tool_turn(
            tool_count=len(request.tools),
            message_count=len(request.messages),
            rounds=rounds,
            outcome="rejected_turn_budget_exhausted",
            tool_name=parsed.name,
        )
        raise ProviderInputError(
            "tool turn budget exhausted "
            f"({configured_limit}); model must answer directly"
        )

    if (
        isinstance(parsed, rt.ParsedToolCall)
        and parsed.name == "Edit"
        and edit_exhausted
    ):
        # Distinct from the turn-budget error above: this is the fixed,
        # non-configurable Edit cap (C4B), not the overall tool-turn budget.
        # The candidate Edit is rejected here -- never executed, never
        # returned to the client -- while any already-accepted results in the
        # transcript are untouched.
        rt.log_tool_turn(
            tool_count=len(request.tools),
            message_count=len(request.messages),
            rounds=rounds,
            outcome="rejected_edit_cap_exhausted",
            tool_name=parsed.name,
        )
        raise ProviderInputError(
            "Edit tool-call limit exhausted "
            f"({rt.MAX_REAL_TOOL_EDIT_CALLS}); no further Edit calls are "
            "permitted for this task"
        )

    schemas = {
        t.name: (t.input_schema or {}) for t in request.tools
    }
    if isinstance(parsed, rt.ParsedToolCall):
        rt.log_tool_turn(
            tool_count=len(request.tools),
            message_count=len(request.messages),
            rounds=rounds,
            outcome="tool_use",
            tool_name=parsed.name,
        )
        return finalize_semantic_result(
            response_id=_new_response_id(),
            model_alias=request.model_alias,
            result=CodingToolUseResult(
                tool_id=new_tool_use_id(),
                name=parsed.name,
                input=parsed.arguments,
                leading_text=parsed.leading_text,
            ),
            tool_schemas=schemas,
        )

    rt.log_tool_turn(
        tool_count=len(request.tools),
        message_count=len(request.messages),
        rounds=rounds,
        outcome="text",
    )
    return finalize_semantic_result(
        response_id=_new_response_id(),
        model_alias=request.model_alias,
        result=CodingTextResult(text=parsed.text),
        tool_schemas=schemas,
    )


def run_coding_chat(
    request: CodingChatRequest,
    *,
    provider: CodingCapableProvider,
) -> CodingChatResponse:
    validate_coding_request(request)
    logger.info(
        "coding_chat provider=%s model_alias=%s message_count=%d system_len=%d tools=%d",
        provider.name,
        request.model_alias,
        len(request.messages),
        len(request.system or ""),
        len(request.tools or []),
    )
    return provider.coding_chat(request)


def coding_chat_with_backend(
    request: CodingChatRequest,
    *,
    settings: Settings | None = None,
    backend: Any | None = None,
) -> CodingChatResponse:
    """Shared OpenVINO path used by providers (text-only in C1)."""
    resolved = settings or get_settings()
    validate_coding_request(request)

    slot_manager = get_slot_manager()
    acquired = slot_manager.acquire("coding_fast")
    if backend is None:
        if acquired.backend is None:
            raise ProviderNotReadyError(
                "coding_fast backend unavailable (mock path should use MockProvider)"
            )
        backend = acquired.backend

    companion = slot_manager.acquire("companion_fast")
    if (
        acquired.backend is not None
        and companion.backend is not None
        and acquired.backend is not companion.backend
    ):
        raise ProviderNotReadyError(
            "coding_fast must share the companion_fast OpenVINO backend instance"
        )

    supports_top_p = bool(
        getattr(backend, "supports_generation_top_p", lambda: False)()
    )
    overrides = resolve_coding_generation(
        request,
        settings=resolved,
        config_supports_top_p=supports_top_p,
    )

    # Slice C2: gated real tool path. Fails closed to the C1 rejection whenever
    # the gate is off or any precondition is unmet.
    if _tools_requested(request):
        from app.coding_real_tools import real_tools_eligible

        eligible, reason = real_tools_eligible(
            request, settings=resolved, backend=backend
        )
        if not eligible:
            logger.info("coding_real_tools_rejected reason=%s", reason)
            raise ProviderNotReadyError(OPENVINO_TOOLS_NOT_READY)
        return _run_real_tool_turn(
            request, backend=backend, overrides=overrides, settings=resolved
        )

    system, history, message = build_coding_history(request)

    generate = getattr(backend, "generate_chat", None)
    if generate is None:
        raise ProviderNotReadyError("backend does not support generate_chat")

    try:
        raw = generate(
            system=system,
            history=history,
            message=message,
            generation_overrides=overrides,
        )
    except TypeError:
        raw = generate(system=system, history=history, message=message)

    text = sanitize_raw_lab_text(str(raw or ""))
    if not text.strip():
        raise ProviderNotReadyError("coding model returned empty output")

    return CodingChatResponse(
        id=_new_response_id(),
        model_alias=request.model_alias,
        content=[CodingTextBlock(type="text", text=text)],
        stop_reason="end_turn",
        usage=CodingUsage(input_tokens=0, output_tokens=0),
    )
