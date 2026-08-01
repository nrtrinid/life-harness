"""Pipeline generation ownership for a single OpenVinoBackend instance.

Invariant: only one active ``pipeline.generate`` call per physical backend.
The worker thread owns the lock for its entire lifetime; HTTP timeouts and
client disconnects request cancellation but must not release ownership early.

Admission (v0.1): when the pipeline is busy, a bounded FIFO waiter queue may
hold additional requests for a configurable wait. Overflow or wait expiry
raises ``ProviderNotReadyError`` (HTTP 503). Health/readiness never take
ownership.
"""

from __future__ import annotations

import threading
import time
from collections import deque
from concurrent.futures import Future
from dataclasses import dataclass, field
from typing import Callable, TypeVar

from app.providers.base import ProviderNotReadyError

T = TypeVar("T")

DEFAULT_MAX_WAITERS = 8
DEFAULT_ADMISSION_WAIT_SECONDS = 60.0


@dataclass
class _Waiter:
    event: threading.Event = field(default_factory=threading.Event)
    cancelled: bool = False


class PipelineOwnership:
    """Non-reentrant generation ownership with worker-lifetime hold.

    Parameters
    ----------
    max_waiters:
        Maximum number of requests that may wait for the pipeline (not counting
        the active owner). ``0`` rejects immediately when busy (legacy).
    admission_wait_seconds:
        Maximum time a waiter may block for exclusive access. ``0`` rejects
        immediately when busy (legacy non-blocking acquire).
    """

    def __init__(
        self,
        *,
        max_waiters: int = DEFAULT_MAX_WAITERS,
        admission_wait_seconds: float = DEFAULT_ADMISSION_WAIT_SECONDS,
    ) -> None:
        if max_waiters < 0:
            raise ValueError("max_waiters must be >= 0")
        if admission_wait_seconds < 0:
            raise ValueError("admission_wait_seconds must be >= 0")
        self._max_waiters = int(max_waiters)
        self._admission_wait_seconds = float(admission_wait_seconds)
        self._owner_alive = False
        self._owner_id: int | None = None
        self._waiters: deque[_Waiter] = deque()
        self._guard = threading.Lock()

    @property
    def busy(self) -> bool:
        with self._guard:
            return self._owner_alive

    @property
    def waiter_count(self) -> int:
        with self._guard:
            return len(self._waiters)

    @property
    def max_waiters(self) -> int:
        return self._max_waiters

    @property
    def admission_wait_seconds(self) -> float:
        return self._admission_wait_seconds

    def _acquire_exclusive(
        self,
        *,
        cancel_event: threading.Event | None,
        busy_message: str,
        overload_message: str,
        admission_timeout_message: str,
    ) -> None:
        """Obtain exclusive ownership, optionally waiting in a FIFO queue."""
        waiter: _Waiter | None = None
        with self._guard:
            if not self._owner_alive:
                self._owner_alive = True
                self._owner_id = threading.get_ident()
                return

            # Legacy / reject-fast path.
            if self._max_waiters == 0 or self._admission_wait_seconds <= 0:
                raise ProviderNotReadyError(busy_message)

            if len(self._waiters) >= self._max_waiters:
                raise ProviderNotReadyError(overload_message)

            waiter = _Waiter()
            self._waiters.append(waiter)

        assert waiter is not None
        deadline = time.monotonic() + self._admission_wait_seconds
        try:
            while not waiter.event.wait(timeout=0.05):
                if cancel_event is not None and cancel_event.is_set():
                    self._invalidate_waiter(waiter)
                    raise ProviderNotReadyError(
                        "Generation cancelled while waiting for OpenVINO pipeline"
                    )
                if time.monotonic() >= deadline:
                    self._invalidate_waiter(waiter)
                    raise ProviderNotReadyError(admission_timeout_message)
            # Granted: previous owner transferred ownership by setting event.
            if waiter.cancelled:
                raise ProviderNotReadyError(
                    "Generation cancelled while waiting for OpenVINO pipeline"
                )
            with self._guard:
                self._owner_id = threading.get_ident()
        except BaseException:
            # If we were granted then failed before returning, release.
            if waiter.event.is_set() and not waiter.cancelled:
                self._release_or_hand_off()
            raise

    def _invalidate_waiter(self, waiter: _Waiter) -> None:
        with self._guard:
            waiter.cancelled = True
            try:
                self._waiters.remove(waiter)
            except ValueError:
                pass

    def _release_or_hand_off(self) -> None:
        with self._guard:
            while self._waiters:
                nxt = self._waiters.popleft()
                if nxt.cancelled:
                    continue
                # Transfer ownership to waiter without clearing _owner_alive.
                nxt.event.set()
                return
            self._owner_alive = False
            self._owner_id = None

    def run(
        self,
        *,
        worker: Callable[[], T],
        timeout_seconds: float | None,
        cancel_event: threading.Event | None = None,
        busy_message: str = "OpenVINO pipeline is busy with another generation",
        overload_message: str = (
            "OpenVINO pipeline admission queue is full; retry shortly"
        ),
        admission_timeout_message: str = (
            "Timed out waiting for OpenVINO pipeline admission"
        ),
    ) -> T:
        """Run ``worker`` under exclusive ownership.

        On generation timeout: request cancel (if provided) and raise without
        releasing ownership — the worker releases when it exits.
        """
        self._acquire_exclusive(
            cancel_event=cancel_event,
            busy_message=busy_message,
            overload_message=overload_message,
            admission_timeout_message=admission_timeout_message,
        )

        result: dict[str, T] = {}
        error: dict[str, BaseException] = {}
        finished = threading.Event()

        def _wrapped() -> None:
            try:
                result["value"] = worker()
            except BaseException as exc:  # noqa: BLE001 — propagate to waiter
                error["exc"] = exc
            finally:
                self._release_or_hand_off()
                finished.set()

        thread = threading.Thread(target=_wrapped, name="ov-pipeline-worker", daemon=True)
        thread.start()

        wait_timeout = None if timeout_seconds is None else float(timeout_seconds)
        if not finished.wait(timeout=wait_timeout):
            if cancel_event is not None:
                cancel_event.set()
            # Ownership retained until worker exits.
            raise ProviderNotReadyError(
                f"Inference timed out after {timeout_seconds}s "
                "(pipeline remains busy until the worker exits)"
            )

        if "exc" in error:
            raise error["exc"]
        return result["value"]

    def run_streaming_worker(
        self,
        *,
        worker: Callable[[], None],
        cancel_event: threading.Event | None = None,
        busy_message: str = "OpenVINO pipeline is busy with another generation",
        overload_message: str = (
            "OpenVINO pipeline admission queue is full; retry shortly"
        ),
        admission_timeout_message: str = (
            "Timed out waiting for OpenVINO pipeline admission"
        ),
    ) -> Future[None]:
        """Start a streaming worker that holds ownership until it finishes.

        Returns a Future that completes when the worker exits (success or error).
        """
        self._acquire_exclusive(
            cancel_event=cancel_event,
            busy_message=busy_message,
            overload_message=overload_message,
            admission_timeout_message=admission_timeout_message,
        )

        future: Future[None] = Future()

        def _wrapped() -> None:
            try:
                worker()
            except BaseException as exc:  # noqa: BLE001
                future.set_exception(exc)
            else:
                if not future.done():
                    future.set_result(None)
            finally:
                self._release_or_hand_off()

        thread = threading.Thread(
            target=_wrapped, name="ov-pipeline-stream-worker", daemon=True
        )
        thread.start()
        return future
