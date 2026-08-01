"""Resolve coding independently while reusing the existing coding protocols."""

from __future__ import annotations

from typing import Protocol

from app.coding_chat import CodingCapableProvider
from app.coding_stream import CodingStreamCapableProvider
from app.config import Settings
from app.models import CodingBackendHealth
from app.providers.base import TranscriptProvider
from app.providers.llama_server_coding import LlamaServerCodingProvider


class CodingProvider(CodingCapableProvider, CodingStreamCapableProvider, Protocol):
    pass


def create_coding_provider(
    settings: Settings,
    inherited_provider: TranscriptProvider,
) -> CodingProvider:
    if settings.coding_backend == "llama_server":
        return LlamaServerCodingProvider(settings)
    return inherited_provider  # type: ignore[return-value]


def coding_backend_health(
    settings: Settings,
    coding_provider: CodingProvider,
) -> CodingBackendHealth:
    if settings.coding_backend == "llama_server":
        assert isinstance(coding_provider, LlamaServerCodingProvider)
        return coding_provider.health()
    inherited = coding_provider.health()  # type: ignore[attr-defined]
    return CodingBackendHealth(
        backend="inherit",
        model_alias=None,
        endpoint=None,
        ready=inherited.provider_ready,
        state="ready" if inherited.provider_ready else "unhealthy",
        message=inherited.message,
    )
