import logging
import os

from dataclasses import dataclass, field

from functools import lru_cache

from pathlib import Path

from typing import Literal
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)



from app.slots.registry import ModelSlotRegistry, load_slot_registry



ProviderName = Literal["mock", "openvino"]
CriticSlotName = Literal["same", "secondary"]
CriticRuntimeName = Literal["mock", "llamacpp"]
CodingBackendName = Literal["inherit", "llama_server"]

DEFAULT_CRITIC_BASE_URL = "http://127.0.0.1:8120/v1"
DEFAULT_CRITIC_MODEL = "phi-4-reasoning-plus"
DEFAULT_CRITIC_TIMEOUT_SECONDS = 30.0
DEFAULT_CODING_LLAMA_BASE_URL = "http://127.0.0.1:8132"
DEFAULT_CODING_LLAMA_MODEL = "local-qwen-coding"
DEFAULT_CODING_LLAMA_TIMEOUT_SECONDS = 180.0
DEFAULT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS = 5.0
DEFAULT_CODING_LLAMA_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DEFAULT_CODING_MAX_TOOL_TURNS = 4
DEFAULT_CODING_MAX_TEST_INVOCATIONS = 2
# Must be kept in sync with b70-agent.ps1's own -ContextSize default -- this
# process has no way to independently discover what llama-server was
# actually started with; SCOUT_CODING_LLAMA_CTX_SIZE is the launcher telling
# this process what it configured, not this process measuring it. 32768 is
# the qualified normal profile (see scripts/b70-agent/README.md for the
# full 8K/16K/32K/64K qualification ladder); 8192 remains the proven
# rollback profile.
DEFAULT_CODING_LLAMA_CTX_SIZE = 32768
MAX_CODING_LLAMA_TIMEOUT_SECONDS = 600.0
MAX_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS = 60.0
MAX_CODING_LLAMA_RESPONSE_BYTES = 16 * 1024 * 1024
# Matches b70-agent.ps1's own -ContextSize upper bound exactly, so a
# misconfigured/inconsistent pair fails validation on whichever side sees
# the out-of-range value first, rather than one side silently accepting a
# value the other side could never have started with.
MIN_CODING_LLAMA_CTX_SIZE = 2048
MAX_CODING_LLAMA_CTX_SIZE = 65536
MAX_CODING_TOOL_TURNS = 12
MAX_CODING_TEST_INVOCATIONS = 4
MAX_CODING_APPROVED_TEST_COMMAND_LENGTH = 512
MAX_CODING_WORKTREE_ROOT_LENGTH = 512
MAX_CODING_WRITE_EVIDENCE_LOG_LENGTH = 512



DEFAULT_MODEL_PATH = "models/qwen3-8b-int4-ov"

DEFAULT_MODEL_ID = "OpenVINO/Qwen3-8B-int4-ov"

DEFAULT_MODELS_CONFIG_PATH = "models.yaml"

DEFAULT_LLAMA_BASE_URL = "http://127.0.0.1:8120"

DEFAULT_MAX_INPUT_CHARS = 18_000

DEFAULT_RAW_LAB_MAX_INPUT_CHARS = 32_000

DEFAULT_TIMEOUT_SECONDS = 180.0

DEFAULT_CRITIC_CONTEXT_MAX_CHARS = 1800



SERVICE_ROOT = Path(__file__).resolve().parent.parent





def _env_flag(name: str, default: bool) -> bool:

    raw = os.getenv(name)

    if raw is None:

        return default

    return raw.lower() in ("1", "true", "yes")





def _parse_warm_slots(raw: str | None) -> tuple[str, ...]:

    if raw is None or not raw.strip():

        return ()

    return tuple(part.strip() for part in raw.split(",") if part.strip())


def validate_coding_llama_base_url(raw: str) -> str:
    """Return a normalized, syntactically loopback-only llama-server URL."""
    value = raw.strip()
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL has an invalid port") from exc

    if parsed.scheme != "http":
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must use plain HTTP")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must not contain userinfo")
    if parsed.hostname not in {"127.0.0.1", "localhost"}:
        raise ValueError(
            "SCOUT_CODING_LLAMA_BASE_URL must target 127.0.0.1 or localhost"
        )
    if port is None:
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must include an explicit port")
    if not 1 <= port <= 65535:
        raise ValueError(
            "SCOUT_CODING_LLAMA_BASE_URL port must be between 1 and 65535"
        )
    if parsed.path not in ("", "/"):
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must not contain a path")
    if parsed.query:
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must not contain a query")
    if parsed.fragment:
        raise ValueError("SCOUT_CODING_LLAMA_BASE_URL must not contain a fragment")
    return f"http://{parsed.hostname}:{port}"


def _positive_float_env(name: str, default: float, maximum: float) -> float:
    value = float(os.getenv(name, str(default)))
    if not 0 < value <= maximum:
        raise ValueError(f"{name} must be > 0 and <= {maximum:g}")
    return value


def _positive_int_env(name: str, default: int, maximum: int) -> int:
    value = int(os.getenv(name, str(default)))
    if not 0 < value <= maximum:
        raise ValueError(f"{name} must be > 0 and <= {maximum}")
    return value


def _ranged_int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    value = int(os.getenv(name, str(default)))
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be >= {minimum} and <= {maximum}")
    return value


def _bounded_str_env(name: str, max_length: int) -> str | None:
    """Read a process-local trusted string. Empty/unset means the feature is off.

    This is the sole intended source of the approved test command: it is read
    once from the environment when this ai-gateway process starts, never from
    a request field, so no session can supply or widen its own command and no
    later request can change what an already-running process will accept.
    """
    raw = os.getenv(name)
    if raw is None:
        return None
    value = raw.strip()
    if not value:
        return None
    if len(value) > max_length:
        raise ValueError(f"{name} must be at most {max_length} characters")
    return value





@dataclass(frozen=True)

class Settings:

    provider: ProviderName

    host: str

    port: int

    model_path: str

    model_id: str

    device: str

    max_new_tokens: int

    timeout_seconds: float

    max_input_chars: int

    raw_lab_max_input_chars: int

    temperature: float

    raw_lab_max_new_tokens: int

    raw_lab_temperature: float

    raw_lab_repetition_penalty: float

    dev_cors: bool

    deep_enabled: bool

    chat_harness_native_chat: bool

    deep_max_extra_passes: int

    models_config_path: str

    warm_slots: tuple[str, ...]

    critic_slot: CriticSlotName

    critic_model_path: str | None

    llama_base_url: str

    llama_timeout_seconds: float

    llama_api_key: str | None

    llama_base_url_explicit: bool

    critic_runtime: CriticRuntimeName

    critic_base_url: str

    critic_model: str

    critic_timeout_seconds: float

    critic_heavy: bool

    debug_thinking_trace: bool

    critic_context_max_chars: int

    real_model_bench_enabled: bool

    memory_rag_enabled: bool

    coding_backend: CodingBackendName = "inherit"
    coding_llama_base_url: str = DEFAULT_CODING_LLAMA_BASE_URL
    coding_llama_model: str = DEFAULT_CODING_LLAMA_MODEL
    coding_llama_timeout_seconds: float = DEFAULT_CODING_LLAMA_TIMEOUT_SECONDS
    coding_llama_connect_timeout_seconds: float = (
        DEFAULT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS
    )
    coding_llama_max_response_bytes: int = DEFAULT_CODING_LLAMA_MAX_RESPONSE_BYTES
    coding_llama_ctx_size: int = DEFAULT_CODING_LLAMA_CTX_SIZE
    coding_llama_api_key: str | None = field(default=None, repr=False)
    coding_llama_tools_enabled: bool = False
    coding_max_tool_turns: int = DEFAULT_CODING_MAX_TOOL_TURNS
    coding_approved_test_command: str | None = None
    coding_max_test_invocations: int = DEFAULT_CODING_MAX_TEST_INVOCATIONS
    coding_worktree_root: str | None = None
    coding_write_evidence_log: str | None = None

    @classmethod

    def from_env(cls) -> "Settings":

        raw_provider = os.getenv("SCOUT_PROVIDER", "mock").lower()

        provider: ProviderName = "openvino" if raw_provider == "openvino" else "mock"

        raw_coding_backend = os.getenv("SCOUT_CODING_BACKEND", "inherit").lower()
        if raw_coding_backend not in ("inherit", "llama_server"):
            raise ValueError(
                "SCOUT_CODING_BACKEND must be one of: inherit, llama_server"
            )
        coding_backend: CodingBackendName = raw_coding_backend  # type: ignore[assignment]
        coding_llama_base_url = validate_coding_llama_base_url(
            os.getenv(
                "SCOUT_CODING_LLAMA_BASE_URL", DEFAULT_CODING_LLAMA_BASE_URL
            )
        )
        coding_llama_model = os.getenv(
            "SCOUT_CODING_LLAMA_MODEL", DEFAULT_CODING_LLAMA_MODEL
        ).strip()
        if not coding_llama_model:
            raise ValueError("SCOUT_CODING_LLAMA_MODEL must be non-empty")
        coding_llama_timeout_seconds = _positive_float_env(
            "SCOUT_CODING_LLAMA_TIMEOUT_SECONDS",
            DEFAULT_CODING_LLAMA_TIMEOUT_SECONDS,
            MAX_CODING_LLAMA_TIMEOUT_SECONDS,
        )
        coding_llama_connect_timeout_seconds = _positive_float_env(
            "SCOUT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS",
            DEFAULT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS,
            MAX_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS,
        )
        if coding_llama_connect_timeout_seconds > coding_llama_timeout_seconds:
            raise ValueError(
                "SCOUT_CODING_LLAMA_CONNECT_TIMEOUT_SECONDS must not exceed "
                "SCOUT_CODING_LLAMA_TIMEOUT_SECONDS"
            )

        max_input_chars = int(
            os.getenv("SCOUT_MAX_INPUT_CHARS", str(DEFAULT_MAX_INPUT_CHARS))
        )

        raw_lab_env = os.getenv("SCOUT_RAW_LAB_MAX_INPUT_CHARS")

        raw_lab_max_input_chars = (

            int(raw_lab_env)
            if raw_lab_env is not None and raw_lab_env.strip()
            else DEFAULT_RAW_LAB_MAX_INPUT_CHARS

        )

        raw_critic_runtime = os.getenv("SCOUT_CRITIC_RUNTIME", "mock").lower()
        if raw_critic_runtime == "llamacpp":
            critic_runtime: CriticRuntimeName = "llamacpp"
        elif raw_critic_runtime != "mock":
            logger.warning(
                "Invalid SCOUT_CRITIC_RUNTIME=%r; falling back to mock",
                raw_critic_runtime,
            )
            critic_runtime = "mock"
        else:
            critic_runtime = "mock"

        return cls(

            provider=provider,

            host=os.getenv("SCOUT_HOST", "127.0.0.1"),

            port=int(os.getenv("SCOUT_PORT", "8111")),

            model_path=os.getenv("SCOUT_MODEL_PATH", DEFAULT_MODEL_PATH),

            model_id=DEFAULT_MODEL_ID,

            device=os.getenv("SCOUT_DEVICE", "GPU"),

            max_new_tokens=int(os.getenv("SCOUT_MAX_NEW_TOKENS", "1024")),

            timeout_seconds=float(
                os.getenv("SCOUT_TIMEOUT_SECONDS", str(DEFAULT_TIMEOUT_SECONDS))
            ),

            max_input_chars=max_input_chars,

            raw_lab_max_input_chars=raw_lab_max_input_chars,

            temperature=float(os.getenv("SCOUT_TEMPERATURE", "0.2")),

            raw_lab_max_new_tokens=int(os.getenv("SCOUT_RAW_LAB_MAX_NEW_TOKENS", "2048")),

            raw_lab_temperature=float(os.getenv("SCOUT_RAW_LAB_TEMPERATURE", "0.7")),

            raw_lab_repetition_penalty=float(

                os.getenv("SCOUT_RAW_LAB_REPETITION_PENALTY", "1.12")

            ),

            dev_cors=_env_flag("SCOUT_DEV_CORS", True),

            deep_enabled=_env_flag("SCOUT_DEEP_ENABLED", True),

            chat_harness_native_chat=_env_flag("SCOUT_CHAT_HARNESS_NATIVE_CHAT", False),

            deep_max_extra_passes=int(os.getenv("SCOUT_DEEP_MAX_EXTRA_PASSES", "2")),

            models_config_path=os.getenv("SCOUT_MODELS_CONFIG", DEFAULT_MODELS_CONFIG_PATH),

            warm_slots=_parse_warm_slots(os.getenv("SCOUT_WARM_SLOTS")),

            critic_slot=(
                "secondary"
                if os.getenv("SCOUT_CRITIC_SLOT", "same").lower() == "secondary"
                else "same"
            ),

            critic_model_path=os.getenv("SCOUT_CRITIC_MODEL_PATH") or None,

            llama_base_url=os.getenv("SCOUT_LLAMA_BASE_URL", DEFAULT_LLAMA_BASE_URL),

            llama_timeout_seconds=float(os.getenv("SCOUT_LLAMA_TIMEOUT_SECONDS", "60")),

            llama_api_key=os.getenv("SCOUT_LLAMA_API_KEY") or None,

            llama_base_url_explicit=os.getenv("SCOUT_LLAMA_BASE_URL") is not None,

            critic_runtime=critic_runtime,

            critic_base_url=os.getenv("SCOUT_CRITIC_BASE_URL", DEFAULT_CRITIC_BASE_URL),

            critic_model=os.getenv("SCOUT_CRITIC_MODEL", DEFAULT_CRITIC_MODEL),

            critic_timeout_seconds=float(
                os.getenv("SCOUT_CRITIC_TIMEOUT_SECONDS", str(DEFAULT_CRITIC_TIMEOUT_SECONDS))
            ),

            critic_heavy=_env_flag("SCOUT_CRITIC_HEAVY", False),

            debug_thinking_trace=_env_flag("SCOUT_DEBUG_THINKING_TRACE", False),

            critic_context_max_chars=int(
                os.getenv(
                    "SCOUT_CRITIC_CONTEXT_MAX_CHARS",
                    str(DEFAULT_CRITIC_CONTEXT_MAX_CHARS),
                )
            ),

            real_model_bench_enabled=_env_flag("SCOUT_REAL_MODEL_BENCH", False),

            memory_rag_enabled=_env_flag("SCOUT_MEMORY_RAG_ENABLED", False),

            coding_backend=coding_backend,

            coding_llama_base_url=coding_llama_base_url,

            coding_llama_model=coding_llama_model,

            coding_llama_timeout_seconds=coding_llama_timeout_seconds,

            coding_llama_connect_timeout_seconds=coding_llama_connect_timeout_seconds,

            coding_llama_max_response_bytes=_positive_int_env(
                "SCOUT_CODING_LLAMA_MAX_RESPONSE_BYTES",
                DEFAULT_CODING_LLAMA_MAX_RESPONSE_BYTES,
                MAX_CODING_LLAMA_RESPONSE_BYTES,
            ),

            coding_llama_ctx_size=_ranged_int_env(
                "SCOUT_CODING_LLAMA_CTX_SIZE",
                DEFAULT_CODING_LLAMA_CTX_SIZE,
                MIN_CODING_LLAMA_CTX_SIZE,
                MAX_CODING_LLAMA_CTX_SIZE,
            ),

            coding_llama_api_key=os.getenv("SCOUT_CODING_LLAMA_API_KEY") or None,

            coding_llama_tools_enabled=_env_flag(
                "SCOUT_ENABLE_REAL_CODING_TOOLS_LLAMA", False
            ),

            coding_max_tool_turns=_positive_int_env(
                "SCOUT_CODING_MAX_TOOL_TURNS",
                DEFAULT_CODING_MAX_TOOL_TURNS,
                MAX_CODING_TOOL_TURNS,
            ),

            coding_approved_test_command=_bounded_str_env(
                "SCOUT_CODING_APPROVED_TEST_COMMAND",
                MAX_CODING_APPROVED_TEST_COMMAND_LENGTH,
            ),

            coding_max_test_invocations=_positive_int_env(
                "SCOUT_CODING_MAX_TEST_INVOCATIONS",
                DEFAULT_CODING_MAX_TEST_INVOCATIONS,
                MAX_CODING_TEST_INVOCATIONS,
            ),

            coding_worktree_root=_bounded_str_env(
                "SCOUT_CODING_WORKTREE_ROOT",
                MAX_CODING_WORKTREE_ROOT_LENGTH,
            ),

            coding_write_evidence_log=_bounded_str_env(
                "SCOUT_CODING_WRITE_EVIDENCE_LOG",
                MAX_CODING_WRITE_EVIDENCE_LOG_LENGTH,
            ),

        )





def get_settings() -> Settings:

    return Settings.from_env()





def resolve_models_config_path(settings: Settings) -> Path:

    path = Path(settings.models_config_path)

    if path.is_absolute():

        return path

    return SERVICE_ROOT / path





@lru_cache

def get_slot_registry() -> ModelSlotRegistry:

    settings = get_settings()

    return load_slot_registry(resolve_models_config_path(settings), settings=settings)





def raw_lab_input_char_limit(settings: Settings) -> int:

    return settings.raw_lab_max_input_chars


