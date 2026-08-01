"""Concurrent direct ai-gateway coding probes (A770 admission gate)."""
from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

BASE = "http://127.0.0.1:8111"


@dataclass
class Result:
    label: str
    ok: bool
    status: int | None
    text: str
    wait_hint_ms: float
    elapsed_ms: float
    error: str | None = None


def post_chat(label: str, prompt: str, expected_token: str) -> Result:
    body = {
        "model_alias": "coding_fast",
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": 64,
        "temperature": 0.1,
    }
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{BASE}/ai/coding/chat",
        data=data,
        headers={"content-type": "application/json"},
        method="POST",
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            raw = resp.read().decode("utf-8")
            elapsed = (time.perf_counter() - t0) * 1000
            payload = json.loads(raw)
            text = payload.get("content") or payload.get("message") or raw
            if isinstance(text, list):
                text = json.dumps(text)
            ok = expected_token in str(text)
            return Result(label, ok, resp.status, str(text)[:500], 0.0, elapsed)
    except urllib.error.HTTPError as exc:
        elapsed = (time.perf_counter() - t0) * 1000
        detail = exc.read().decode("utf-8", errors="replace")
        return Result(label, False, exc.code, detail[:500], 0.0, elapsed, error=detail)
    except Exception as exc:  # noqa: BLE001
        elapsed = (time.perf_counter() - t0) * 1000
        return Result(label, False, None, "", 0.0, elapsed, error=str(exc))


def main() -> None:
    cases = [
        ("A", "Reply with exactly one token: ALPHA_MARK_77", "ALPHA_MARK_77"),
        ("B", "Reply with exactly one token: BETA_MARK_88", "BETA_MARK_88"),
        ("C", "Reply with exactly one token: GAMMA_MARK_99", "GAMMA_MARK_99"),
    ]
    barrier = threading.Barrier(len(cases))
    results: list[Result] = []
    lock = threading.Lock()

    def run(label: str, prompt: str, expected: str) -> None:
        barrier.wait(timeout=10)
        r = post_chat(label, prompt, expected)
        with lock:
            results.append(r)

    threads = [
        threading.Thread(target=run, args=case) for case in cases
    ]
    t0 = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=600)
    wall = (time.perf_counter() - t0) * 1000

    busy = [r for r in results if r.status == 503]
    print(json.dumps({
        "wall_ms": round(wall, 1),
        "results": [
            {
                "label": r.label,
                "ok": r.ok,
                "status": r.status,
                "elapsed_ms": round(r.elapsed_ms, 1),
                "text": r.text,
                "error": r.error,
            }
            for r in sorted(results, key=lambda x: x.label)
        ],
        "busy_count": len(busy),
        "all_ok": all(r.ok for r in results) and len(results) == 3,
    }, indent=2))


if __name__ == "__main__":
    main()
