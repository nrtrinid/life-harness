"""Deterministic bounded pipeline admission tests (no GPU / network / weights)."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.backends.pipeline_ownership import PipelineOwnership
from app.main import app
from app.providers.base import ProviderNotReadyError


def test_legacy_reject_fast_reproduces_one_success_one_busy() -> None:
    """Regression: non-blocking admission yields one success and one immediate busy."""
    ownership = PipelineOwnership(max_waiters=0, admission_wait_seconds=0.0)
    release = threading.Event()
    first_started = threading.Event()
    barrier = threading.Barrier(2)
    outcomes: list[str] = []
    lock = threading.Lock()

    def worker(label: str) -> None:
        barrier.wait(timeout=2)

        def body() -> str:
            first_started.set()
            release.wait(timeout=5)
            return label

        try:
            result = ownership.run(
                worker=body,
                timeout_seconds=5.0,
                cancel_event=threading.Event(),
            )
            with lock:
                outcomes.append(f"ok:{result}")
        except ProviderNotReadyError as exc:
            with lock:
                outcomes.append(f"busy:{exc}")

    with ThreadPoolExecutor(max_workers=2) as pool:
        futs = [pool.submit(worker, "A"), pool.submit(worker, "B")]
        assert first_started.wait(timeout=2)
        # Busy path should finish while owner still holds the pipeline.
        for _ in range(50):
            with lock:
                if any(o.startswith("busy:") for o in outcomes):
                    break
            time.sleep(0.02)
        with lock:
            assert any(o.startswith("busy:") for o in outcomes)
            assert not any(o.startswith("ok:") for o in outcomes)
        release.set()
        for f in futs:
            f.result(timeout=5)

    oks = [o for o in outcomes if o.startswith("ok:")]
    busies = [o for o in outcomes if o.startswith("busy:")]
    assert len(oks) == 1
    assert len(busies) == 1
    assert "busy" in busies[0].lower()


def test_two_non_streaming_serialize_and_both_complete() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    order: list[str] = []
    lock = threading.Lock()
    first_entered = threading.Event()
    allow_first_finish = threading.Event()
    barrier = threading.Barrier(2)
    first_label: list[str] = []

    def make_worker(label: str):
        def body() -> str:
            with lock:
                order.append(f"enter:{label}")
                if not first_label:
                    first_label.append(label)
            if first_label[0] == label:
                first_entered.set()
                allow_first_finish.wait(timeout=5)
            with lock:
                order.append(f"exit:{label}")
            return label

        return body

    results: dict[str, str] = {}

    def run_label(label: str) -> None:
        barrier.wait(timeout=2)
        results[label] = ownership.run(
            worker=make_worker(label),
            timeout_seconds=5.0,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        fa = pool.submit(run_label, "A")
        fb = pool.submit(run_label, "B")
        assert first_entered.wait(timeout=2)
        time.sleep(0.05)
        with lock:
            assert order == [f"enter:{first_label[0]}"]
        allow_first_finish.set()
        fa.result(timeout=5)
        fb.result(timeout=5)

    assert results == {"A": "A", "B": "B"}
    other = "B" if first_label[0] == "A" else "A"
    assert order == [
        f"enter:{first_label[0]}",
        f"exit:{first_label[0]}",
        f"enter:{other}",
        f"exit:{other}",
    ]


def test_two_streaming_serialize_and_both_finish() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    order: list[str] = []
    lock = threading.Lock()
    first_entered = threading.Event()
    allow_first_finish = threading.Event()
    barrier = threading.Barrier(2)

    def make_worker(label: str):
        def body() -> None:
            with lock:
                order.append(f"enter:{label}")
            if not first_entered.is_set():
                first_entered.set()
                allow_first_finish.wait(timeout=5)
            with lock:
                order.append(f"exit:{label}")

        return body

    def run_label(label: str) -> None:
        barrier.wait(timeout=2)
        fut = ownership.run_streaming_worker(worker=make_worker(label))
        fut.result(timeout=5)

    with ThreadPoolExecutor(max_workers=2) as pool:
        fa = pool.submit(run_label, "A")
        fb = pool.submit(run_label, "B")
        assert first_entered.wait(timeout=2)
        time.sleep(0.05)
        with lock:
            assert len([x for x in order if x.startswith("enter:")]) == 1
        allow_first_finish.set()
        fa.result(timeout=5)
        fb.result(timeout=5)

    assert ownership.busy is False
    assert sorted(order) == ["enter:A", "enter:B", "exit:A", "exit:B"]
    # Strict serialization: first exit before second enter.
    assert order.index("exit:" + order[0].split(":")[1]) < order.index(
        "enter:" + ("B" if order[0].endswith("A") else "A")
    )


def test_stream_then_non_stream_serializes() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    order: list[str] = []
    stream_entered = threading.Event()
    allow_stream = threading.Event()
    non_started_wait = threading.Event()

    def stream_worker() -> None:
        order.append("stream:enter")
        stream_entered.set()
        allow_stream.wait(timeout=5)
        order.append("stream:exit")

    def non_worker() -> str:
        order.append("non:enter")
        order.append("non:exit")
        return "non"

    fut = ownership.run_streaming_worker(worker=stream_worker)
    assert stream_entered.wait(timeout=2)

    def run_non() -> str:
        non_started_wait.set()
        return ownership.run(worker=non_worker, timeout_seconds=5.0)

    with ThreadPoolExecutor(max_workers=1) as pool:
        non_fut = pool.submit(run_non)
        assert non_started_wait.wait(timeout=2)
        time.sleep(0.05)
        assert order == ["stream:enter"]
        allow_stream.set()
        assert non_fut.result(timeout=5) == "non"
        fut.result(timeout=5)

    assert order == ["stream:enter", "stream:exit", "non:enter", "non:exit"]


def test_non_stream_then_stream_serializes() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    order: list[str] = []
    non_entered = threading.Event()
    allow_non = threading.Event()
    stream_wait_started = threading.Event()

    def non_worker() -> str:
        order.append("non:enter")
        non_entered.set()
        allow_non.wait(timeout=5)
        order.append("non:exit")
        return "non"

    def stream_worker() -> None:
        order.append("stream:enter")
        order.append("stream:exit")

    with ThreadPoolExecutor(max_workers=2) as pool:
        non_fut = pool.submit(
            lambda: ownership.run(worker=non_worker, timeout_seconds=5.0)
        )
        assert non_entered.wait(timeout=2)

        def run_stream() -> None:
            stream_wait_started.set()
            ownership.run_streaming_worker(worker=stream_worker).result(timeout=5)

        stream_fut = pool.submit(run_stream)
        assert stream_wait_started.wait(timeout=2)
        time.sleep(0.05)
        assert order == ["non:enter"]
        allow_non.set()
        assert non_fut.result(timeout=5) == "non"
        stream_fut.result(timeout=5)

    assert order == ["non:enter", "non:exit", "stream:enter", "stream:exit"]


def test_queue_capacity_enforced() -> None:
    ownership = PipelineOwnership(max_waiters=1, admission_wait_seconds=5.0)
    release = threading.Event()
    owner_started = threading.Event()
    waiter_queued = threading.Event()

    def owner() -> str:
        owner_started.set()
        release.wait(timeout=5)
        return "owner"

    def waiter() -> str:
        waiter_queued.set()
        return "waiter"

    with ThreadPoolExecutor(max_workers=3) as pool:
        f_owner = pool.submit(
            lambda: ownership.run(worker=owner, timeout_seconds=5.0)
        )
        assert owner_started.wait(timeout=2)
        f_wait = pool.submit(
            lambda: ownership.run(worker=waiter, timeout_seconds=5.0)
        )
        # Wait until waiter is in queue (busy + waiter_count).
        for _ in range(40):
            if ownership.waiter_count >= 1:
                break
            time.sleep(0.025)
        assert ownership.waiter_count == 1
        with pytest.raises(ProviderNotReadyError, match="admission queue is full"):
            ownership.run(worker=lambda: "overflow", timeout_seconds=1.0)
        release.set()
        assert f_owner.result(timeout=5) == "owner"
        assert f_wait.result(timeout=5) == "waiter"
    assert waiter_queued.is_set()


def test_admission_wait_timeout_structured_error() -> None:
    ownership = PipelineOwnership(max_waiters=2, admission_wait_seconds=0.15)
    release = threading.Event()
    owner_started = threading.Event()

    def owner() -> str:
        owner_started.set()
        release.wait(timeout=5)
        return "owner"

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_owner = pool.submit(
            lambda: ownership.run(worker=owner, timeout_seconds=5.0)
        )
        assert owner_started.wait(timeout=2)
        with pytest.raises(
            ProviderNotReadyError, match="Timed out waiting for OpenVINO pipeline admission"
        ):
            ownership.run(worker=lambda: "late", timeout_seconds=5.0)
        release.set()
        assert f_owner.result(timeout=5) == "owner"
    assert ownership.busy is False
    assert ownership.waiter_count == 0


def test_cancel_while_waiting_does_not_consume_future_slot() -> None:
    ownership = PipelineOwnership(max_waiters=2, admission_wait_seconds=5.0)
    release = threading.Event()
    owner_started = threading.Event()
    cancel_event = threading.Event()

    def owner() -> str:
        owner_started.set()
        release.wait(timeout=5)
        return "owner"

    with ThreadPoolExecutor(max_workers=3) as pool:
        f_owner = pool.submit(
            lambda: ownership.run(worker=owner, timeout_seconds=5.0)
        )
        assert owner_started.wait(timeout=2)

        def waiting() -> None:
            ownership.run(
                worker=lambda: "cancelled-waiter",
                timeout_seconds=5.0,
                cancel_event=cancel_event,
            )

        f_wait = pool.submit(waiting)
        for _ in range(40):
            if ownership.waiter_count >= 1:
                break
            time.sleep(0.025)
        assert ownership.waiter_count == 1
        cancel_event.set()
        with pytest.raises(ProviderNotReadyError, match="cancelled while waiting"):
            f_wait.result(timeout=5)
        assert ownership.waiter_count == 0

        # Slot freed: another waiter can enqueue and later run.
        second_done = threading.Event()

        def second() -> str:
            result = ownership.run(worker=lambda: "second", timeout_seconds=5.0)
            second_done.set()
            return result

        f_second = pool.submit(second)
        for _ in range(40):
            if ownership.waiter_count >= 1 or second_done.is_set():
                break
            time.sleep(0.025)
        release.set()
        assert f_owner.result(timeout=5) == "owner"
        assert f_second.result(timeout=5) == "second"


def test_cancel_during_streaming_releases_pipeline() -> None:
    ownership = PipelineOwnership(max_waiters=2, admission_wait_seconds=5.0)
    cancel_event = threading.Event()
    started = threading.Event()
    release = threading.Event()

    def worker() -> None:
        started.set()
        while not cancel_event.is_set() and not release.wait(timeout=0.05):
            pass

    fut = ownership.run_streaming_worker(
        worker=worker,
        cancel_event=cancel_event,
    )
    assert started.wait(timeout=2)
    assert ownership.busy is True
    cancel_event.set()
    release.set()
    fut.result(timeout=5)
    assert ownership.busy is False
    assert ownership.run(worker=lambda: "next", timeout_seconds=1.0) == "next"


def test_backend_failure_releases_ownership() -> None:
    ownership = PipelineOwnership(max_waiters=2, admission_wait_seconds=5.0)

    def boom() -> str:
        raise RuntimeError("pipeline explode")

    with pytest.raises(RuntimeError, match="pipeline explode"):
        ownership.run(worker=boom, timeout_seconds=1.0)
    assert ownership.busy is False
    assert ownership.run(worker=lambda: "recovered", timeout_seconds=1.0) == "recovered"

    def boom_stream() -> None:
        raise RuntimeError("stream explode")

    fut = ownership.run_streaming_worker(worker=boom_stream)
    with pytest.raises(RuntimeError, match="stream explode"):
        fut.result(timeout=2)
    assert ownership.busy is False


def test_no_response_content_crossover() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    barrier = threading.Barrier(3)
    payloads = {"A": "alpha-unique-payload", "B": "beta-unique-payload", "C": "gamma-unique"}

    def run_label(label: str) -> str:
        barrier.wait(timeout=2)

        def body() -> str:
            # Hold briefly so others queue, proving serialization under load.
            time.sleep(0.02)
            return payloads[label]

        return ownership.run(worker=body, timeout_seconds=5.0)

    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = {label: pool.submit(run_label, label) for label in payloads}
        results = {label: futs[label].result(timeout=5) for label in payloads}

    assert results == payloads


def test_health_remains_responsive_during_blocked_generation() -> None:
    ownership = PipelineOwnership(max_waiters=2, admission_wait_seconds=5.0)
    release = threading.Event()
    started = threading.Event()

    def holder() -> str:
        started.set()
        release.wait(timeout=10)
        return "held"

    with ThreadPoolExecutor(max_workers=1) as pool:
        fut = pool.submit(
            lambda: ownership.run(worker=holder, timeout_seconds=15.0)
        )
        assert started.wait(timeout=2)
        assert ownership.busy is True
        with TestClient(app) as client:
            response = client.get("/health")
        assert response.status_code == 200
        body = response.json()
        assert body.get("status") in {"ok", "degraded", "ready"} or "status" in body
        release.set()
        assert fut.result(timeout=5) == "held"


def test_companion_and_coding_share_ownership_intentionally() -> None:
    """Same OpenVinoBackend instance shares one PipelineOwnership (slot alias)."""
    from app.config import Settings
    from app.slots.manager import ModelSlotManager
    from app.slots.registry import load_slot_registry
    from app.config import resolve_models_config_path

    settings = Settings.from_env()
    registry = load_slot_registry(resolve_models_config_path(settings), settings=settings)
    manager = ModelSlotManager(settings, registry)
    coding = manager.acquire("coding_fast")
    companion = manager.acquire("companion_fast")
    assert coding.backend is companion.backend
    if coding.backend is not None:
        assert coding.backend.generation_lock is companion.backend.generation_lock


def test_mock_provider_does_not_use_pipeline_ownership() -> None:
    from app.providers.mock import MockProvider

    provider = MockProvider()
    assert not hasattr(provider, "_ownership")
    assert not hasattr(provider, "pipeline_busy")


def test_fifo_waiter_order() -> None:
    ownership = PipelineOwnership(max_waiters=4, admission_wait_seconds=5.0)
    release = threading.Event()
    owner_started = threading.Event()
    order: list[str] = []
    lock = threading.Lock()

    def owner() -> str:
        owner_started.set()
        release.wait(timeout=5)
        return "owner"

    def make(label: str):
        def body() -> str:
            with lock:
                order.append(label)
            return label

        return body

    with ThreadPoolExecutor(max_workers=4) as pool:
        f_owner = pool.submit(
            lambda: ownership.run(worker=owner, timeout_seconds=5.0)
        )
        assert owner_started.wait(timeout=2)
        futs = []
        for label in ("W1", "W2", "W3"):
            futs.append(
                pool.submit(
                    lambda lab=label: ownership.run(
                        worker=make(lab), timeout_seconds=5.0
                    )
                )
            )
            # Ensure enqueue order is stable.
            for _ in range(40):
                if ownership.waiter_count >= len(futs):
                    break
                time.sleep(0.01)
        release.set()
        assert f_owner.result(timeout=5) == "owner"
        results = [f.result(timeout=5) for f in futs]

    assert results == ["W1", "W2", "W3"]
    assert order == ["W1", "W2", "W3"]
