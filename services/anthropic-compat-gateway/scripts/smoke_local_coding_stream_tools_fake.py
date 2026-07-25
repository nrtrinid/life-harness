#!/usr/bin/env python3
"""In-process smoke: streamed local tool loop (Slice C3) with a fake upstream.

Proves the full client-visible loop over SSE:

    stream=true + Read  -> streamed tool_use
    synthetic client executes Read, returns tool_result
    stream=true         -> streamed tool_use (Edit)
    synthetic client executes Edit, returns tool_result
    stream=true         -> streamed final text

The synthetic client stands in for Claude Code. **No filesystem tool runs
inside either gateway** — the smoke's fake executor only returns canned strings.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx

_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(_SERVICE_ROOT))

READ_SCHEMA = {
    "type": "object",
    "properties": {"file_path": {"type": "string"}},
    "required": ["file_path"],
}
EDIT_SCHEMA = {
    "type": "object",
    "properties": {
        "file_path": {"type": "string"},
        "old_string": {"type": "string"},
        "new_string": {"type": "string"},
    },
    "required": ["file_path", "old_string", "new_string"],
}
TOOLS = [
    {"name": "Read", "description": "Read a file", "input_schema": READ_SCHEMA},
    {"name": "Edit", "description": "Edit a file", "input_schema": EDIT_SCHEMA},
]


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    name = None
    for line in text.splitlines():
        if line.startswith("event: "):
            name = line[len("event: "):].strip()
        elif line.startswith("data: ") and name:
            events.append((name, json.loads(line[len("data: "):])))
            name = None
    return events


def accumulate(events: list[tuple[str, dict]]) -> dict:
    message: dict = {}
    blocks: list[dict] = []
    for name, payload in events:
        if name == "message_start":
            message = dict(payload["message"])
            blocks = []
        elif name == "content_block_start":
            blocks.append(dict(payload["content_block"]))
        elif name == "content_block_delta":
            delta, idx = payload["delta"], payload["index"]
            if delta["type"] == "text_delta":
                blocks[idx]["text"] = blocks[idx].get("text", "") + delta["text"]
            elif delta["type"] == "input_json_delta":
                blocks[idx]["_json"] = blocks[idx].get("_json", "") + delta["partial_json"]
        elif name == "message_delta":
            message["stop_reason"] = payload["delta"]["stop_reason"]
    for b in blocks:
        if "_json" in b:
            b["input"] = json.loads(b.pop("_json"))
    message["content"] = blocks
    return message


def main() -> int:
    from fastapi.testclient import TestClient

    from app.config import Settings
    from app.main import build_app
    from app.providers.local_coding import LocalCodingProvider
    from app.upstream.coding_client import CodingClient

    # Fake local model: Read, then Edit, then final text.
    responses = [
        {"content": [{"type": "tool_use", "id": "toolu_read_1", "name": "Read",
                      "input": {"file_path": "target.txt"}}], "stop_reason": "tool_use"},
        {"content": [{"type": "tool_use", "id": "toolu_edit_1", "name": "Edit",
                      "input": {"file_path": "target.txt",
                                "old_string": "status=before",
                                "new_string": "status=after"}}], "stop_reason": "tool_use"},
        {"content": [{"type": "text", "text": "Updated target.txt to status=after."}],
         "stop_reason": "end_turn"},
    ]
    state = {"i": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/ai/coding/chat", request.url.path
        payload = json.loads(request.content.decode("utf-8"))
        assert payload["stream"] is False, "C3 must call the non-streaming endpoint"
        assert payload["model_alias"] == "coding_fast"
        body = responses[state["i"]]
        state["i"] += 1
        return httpx.Response(200, json={
            "id": "coding_smoke", "model_alias": "coding_fast",
            "content": body["content"], "stop_reason": body["stop_reason"],
            "usage": {"input_tokens": 0, "output_tokens": 0}})

    settings = Settings(
        provider="local_coding", host="127.0.0.1", port=8131, auth_token="",
        allow_no_auth=True, enable_real=False, log_bodies=False,
        max_input_chars=100_000, enable_local_coding=True,
        local_coding_base_url="http://127.0.0.1:8111",
        local_coding_timeout_seconds=30.0,
        local_coding_connect_timeout_seconds=5.0,
        local_coding_max_response_bytes=1_048_576,
        local_coding_model_alias="local-qwen-coding",
        enable_local_coding_stream_tools=True,
    )
    client = CodingClient(base_url="http://127.0.0.1:8111", timeout=5.0,
                          connect_timeout=1.0, max_response_bytes=1_048_576,
                          transport=httpx.MockTransport(handler))
    provider = LocalCodingProvider(settings, client=client)
    app = build_app(settings)

    # Synthetic client-side executor. Returns canned results; never touches disk.
    def execute_tool(name: str, tool_input: dict) -> str:
        if name == "Read":
            return "status=before\n"
        if name == "Edit":
            return f"Edited {tool_input['file_path']}: 1 replacement."
        raise AssertionError(f"smoke executor refused unexpected tool {name!r}")

    messages: list[dict] = [
        {"role": "user", "content": "Change status=before to status=after in target.txt."}
    ]

    with TestClient(app) as http:
        http.app.state.provider = provider

        for turn in range(3):
            r = http.post("/v1/messages", json={
                "model": "local-qwen-coding", "max_tokens": 512, "stream": True,
                "messages": messages, "tools": TOOLS})
            assert r.status_code == 200, r.text
            assert r.headers["content-type"].startswith("text/event-stream")

            events = parse_sse(r.text)
            names = [n for n, _ in events]
            assert names[0] == "message_start", names
            assert names[-1] == "message_stop", names
            assert names.count("message_start") == 1
            assert names.count("message_stop") == 1

            msg = accumulate(events)
            if msg["stop_reason"] == "tool_use":
                block = msg["content"][0]
                assert block["type"] == "tool_use"
                assert block["id"], "tool_use must carry a non-empty id"
                print(f"ok: turn {turn} streamed tool_use {block['name']} "
                      f"id={block['id']} input={block['input']}")

                result = execute_tool(block["name"], block["input"])
                messages = messages + [
                    {"role": "assistant", "content": [
                        {"type": "tool_use", "id": block["id"], "name": block["name"],
                         "input": block["input"]}]},
                    {"role": "user", "content": [
                        {"type": "tool_result", "tool_use_id": block["id"],
                         "content": result}]},
                ]
            else:
                text = "".join(b.get("text", "") for b in msg["content"]
                               if b.get("type") == "text")
                assert text.strip(), "final turn must carry text"
                print(f"ok: turn {turn} streamed final text: {text.strip()[:60]}")
                break

    assert state["i"] == 3, f"expected 3 upstream calls, saw {state['i']}"
    provider.close()
    print("smoke_local_coding_stream_tools_fake: all checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
