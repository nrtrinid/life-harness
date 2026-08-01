"""Concurrent ACGW /v1/messages probes (streaming + non-streaming)."""
from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

BASE = "http://127.0.0.1:8131"


@dataclass
class Result:
    label: str
    stream: bool
    ok: bool
    status: int | None
    text: str
    elapsed_ms: float
    error: str | None = None


def extract_text_nonstream(payload: dict) -> str:
    parts: list[str] = []
    for block in payload.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text") or ""))
    return "".join(parts)


def extract_text_stream(raw: str) -> str:
    parts: list[str] = []
    for line in raw.splitlines():
        if not line.startswith("data: "):
            continue
        data = line[6:]
        if data.strip() == "[DONE]":
            continue
        try:
            evt = json.loads(data)
        except json.JSONDecodeError:
            continue
        if evt.get("type") == "content_block_delta":
            delta = evt.get("delta") or {}
            if delta.get("type") == "text_delta":
                parts.append(str(delta.get("text") or ""))
    return "".join(parts)


def post_messages(label: str, prompt: str, expected: str, *, stream: bool) -> Result:
    body = {
        "model": "local-qwen-coding",
        "max_tokens": 64,
        "stream": stream,
        "messages": [{"role": "user", "content": prompt}],
    }
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{BASE}/v1/messages",
        data=data,
        headers={
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
        },
        method="POST",
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            raw = resp.read().decode("utf-8")
            elapsed = (time.perf_counter() - t0) * 1000
            if stream:
                text = extract_text_stream(raw)
            else:
                text = extract_text_nonstream(json.loads(raw))
            return Result(label, stream, expected in text, resp.status, text[:500], elapsed)
    except urllib.error.HTTPError as exc:
        elapsed = (time.perf_counter() - t0) * 1000
        detail = exc.read().decode("utf-8", errors="replace")
        return Result(label, stream, False, exc.code, detail[:500], elapsed, error=detail)
    except Exception as exc:  # noqa: BLE001
        elapsed = (time.perf_counter() - t0) * 1000
        return Result(label, stream, False, None, "", elapsed, error=str(exc))


def main() -> None:
    cases = [
        ("S1", "Reply with exactly one token: STREAM_ONE_11", "STREAM_ONE_11", True),
        ("N1", "Reply with exactly one token: NONSTREAM_22", "NONSTREAM_22", False),
        ("S2", "Reply with exactly one token: STREAM_TWO_33", "STREAM_TWO_33", True),
    ]
    barrier = threading.Barrier(len(cases))
    results: list[Result] = []
    lock = threading.Lock()

    def run(label: str, prompt: str, expected: str, stream: bool) -> None:
        barrier.wait(timeout=10)
        r = post_messages(label, prompt, expected, stream=stream)
        with lock:
            results.append(r)

    threads = [threading.Thread(target=run, args=c) for c in cases]
    t0 = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=600)
    wall = (time.perf_counter() - t0) * 1000
    busy = [r for r in results if r.status == 503]
    print(
        json.dumps(
            {
                "wall_ms": round(wall, 1),
                "busy_count": len(busy),
                "all_ok": all(r.ok for r in results) and len(results) == 3,
                "results": [
                    {
                        "label": r.label,
                        "stream": r.stream,
                        "ok": r.ok,
                        "status": r.status,
                        "elapsed_ms": round(r.elapsed_ms, 1),
                        "text": r.text,
                        "error": r.error,
                    }
                    for r in sorted(results, key=lambda x: x.label)
                ],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
