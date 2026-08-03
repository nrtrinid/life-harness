"""Encode a completed local coding result as Anthropic SSE (Coding Slice C3).

Claude Code sends tool-bearing requests with ``stream: true``. The local model
lane produces a *complete, already-validated* typed result ΓÇö either final text
or exactly one tool call. This module converts that finished result into the
streamed Anthropic wire protocol Claude Code requires.

**Generation is buffered, not incremental.** Every event emitted here is built
after the upstream call has fully returned. The deltas exist to satisfy the
wire protocol; they are not evidence of token-by-token latency and must never
be described as such.

Nothing here executes a tool. It only re-encodes a result the client will act
on.
"""

from __future__ import annotations

import json
from typing import Any

from app.providers.base import PreStreamProviderError
from app.translate import events as ev

#: Text delta size for buffered final text. Bounded and deterministic so tests
#: can assert an exact event sequence.
TEXT_DELTA_CHARS = 96

#: Tool arguments are emitted as a single ``input_json_delta``. Splitting a
#: serialized object across deltas would require emitting syntactically
#: incomplete JSON fragments; one whole-object delta is valid and is what the
#: protocol permits.
TOOL_INPUT_SINGLE_DELTA = True


def _chunk(text: str, size: int) -> list[str]:
    if not text:
        return []
    return [text[i : i + size] for i in range(0, len(text), size)]


def encode_text_result(
    *,
    message_id: str,
    model: str,
    text: str,
    output_tokens: int = 0,
    input_tokens: int = 0,
) -> list[tuple[str, dict[str, Any]]]:
    """message_start ΓåÆ text block ΓåÆ deltas ΓåÆ stop ΓåÆ message_delta ΓåÆ message_stop."""
    if not text.strip():
        raise PreStreamProviderError(
            "local coding stream: refusing to encode an empty text result",
            error_type="api_error",
            status_code=502,
        )

    out: list[tuple[str, dict[str, Any]]] = [
        ev.message_start_event(
            message_id=message_id, model=model, input_tokens=input_tokens
        ),
        ev.content_block_start_text(index=0),
    ]
    for piece in _chunk(text, TEXT_DELTA_CHARS):
        out.append(ev.content_block_delta_text(index=0, text=piece))
    out.append(ev.content_block_stop(index=0))
    out.append(ev.message_delta(stop_reason="end_turn", output_tokens=output_tokens))
    out.append(ev.message_stop())
    return out


def encode_tool_use_result(
    *,
    message_id: str,
    model: str,
    tool_id: str,
    tool_name: str,
    tool_input: dict[str, Any],
    output_tokens: int = 0,
    input_tokens: int = 0,
) -> list[tuple[str, dict[str, Any]]]:
    """message_start ΓåÆ tool_use block ΓåÆ input_json delta ΓåÆ stop ΓåÆ message_stop.

    ``tool_id`` is passed through verbatim from the upstream typed result. It is
    never regenerated here: the client echoes it back as ``tool_result.tool_use_id``
    on the next turn, and the transcript validator matches on it.
    """
    if not tool_id or not tool_id.strip():
        raise PreStreamProviderError(
            "local coding stream: upstream tool_use is missing an id",
            error_type="api_error",
            status_code=502,
        )
    if not tool_name or not tool_name.strip():
        raise PreStreamProviderError(
            "local coding stream: upstream tool_use is missing a name",
            error_type="api_error",
            status_code=502,
        )
    if not isinstance(tool_input, dict):
        raise PreStreamProviderError(
            "local coding stream: upstream tool_use input must be a JSON object",
            error_type="api_error",
            status_code=502,
        )

    try:
        serialized = json.dumps(tool_input, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise PreStreamProviderError(
            f"local coding stream: tool input is not JSON-serializable: {exc}",
            error_type="api_error",
            status_code=502,
        ) from exc

    return [
        ev.message_start_event(
            message_id=message_id, model=model, input_tokens=input_tokens
        ),
        ev.content_block_start_tool_use(index=0, tool_id=tool_id, name=tool_name),
        ev.content_block_delta_input_json(index=0, partial_json=serialized),
        ev.content_block_stop(index=0),
        ev.message_delta(stop_reason="tool_use", output_tokens=output_tokens),
        ev.message_stop(),
    ]


def encode_coding_response(
    *,
    message_id: str,
    model: str,
    content_blocks: list[dict[str, Any]],
    stop_reason: str,
    output_tokens: int = 0,
    input_tokens: int = 0,
) -> list[tuple[str, dict[str, Any]]]:
    """Encode one already-validated upstream coding response as SSE.

    Exactly one assistant outcome is representable per response: final text, or
    a single tool call. A response carrying more than one ``tool_use`` block, or
    a tool call plus trailing text, is rejected rather than partially encoded.
    """
    tool_blocks = [b for b in content_blocks if b.get("type") == "tool_use"]
    text_blocks = [b for b in content_blocks if b.get("type") == "text"]
    unknown = [
        b for b in content_blocks if b.get("type") not in ("text", "tool_use")
    ]

    if unknown:
        raise PreStreamProviderError(
            f"local coding stream: unsupported upstream block type "
            f"{unknown[0].get('type')!r}",
            error_type="api_error",
            status_code=502,
        )
    if len(tool_blocks) > 1:
        raise PreStreamProviderError(
            "local coding stream: upstream returned more than one tool_use block",
            error_type="api_error",
            status_code=502,
        )

    if tool_blocks:
        if text_blocks:
            raise PreStreamProviderError(
                "local coding stream: upstream mixed text with tool_use",
                error_type="api_error",
                status_code=502,
            )
        if stop_reason != "tool_use":
            raise PreStreamProviderError(
                f"local coding stream: tool_use block with stop_reason "
                f"{stop_reason!r}",
                error_type="api_error",
                status_code=502,
            )
        block = tool_blocks[0]
        if not isinstance(block.get("input"), dict):
            raise PreStreamProviderError(
                "local coding stream: upstream tool_use input must be a JSON object",
                error_type="api_error",
                status_code=502,
            )
        return encode_tool_use_result(
            message_id=message_id,
            model=model,
            tool_id=str(block.get("id") or ""),
            tool_name=str(block.get("name") or ""),
            tool_input=block["input"],
            output_tokens=output_tokens,
            input_tokens=input_tokens,
        )

    if stop_reason == "tool_use":
        raise PreStreamProviderError(
            "local coding stream: stop_reason=tool_use without a tool_use block",
            error_type="api_error",
            status_code=502,
        )

    text = "".join(str(b.get("text") or "") for b in text_blocks)
    return encode_text_result(
        message_id=message_id,
        model=model,
        text=text,
        output_tokens=output_tokens,
        input_tokens=input_tokens,
    )
