"""Structured coding patch proposals — schema, fail-closed parser, validator
and atomic applier (Coding Slice C4C).

Deliberate boundary decision
----------------------------
This module lives OUTSIDE ``services/ai-gateway/app``. The ai-gateway and ACGW
continue to translate and validate model output only; neither gains any
filesystem-write capability from this slice. The gateway's sole involvement is
a default-off gate and an optional system-prompt instruction. Everything that
touches the filesystem lives here, in the external deterministic executor.

There is no shell, no subprocess, no Git, and no code evaluation anywhere in
this module. Patch payloads are pure data.

Scope of this initial slice: replacement of exact existing text in existing
files only. No file creation, no deletion, no renames, no binary files.
"""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

FENCE_LANGUAGE = "local-patch-set"

#: Hard limits. Deliberately mirror the C4B four-Edit cap.
MAX_EDITS = 4
MAX_FILES = 4
MAX_NEW_STRING_BYTES = 32 * 1024
MAX_PAYLOAD_BYTES = 64 * 1024

_ALLOWED_TOP_LEVEL = frozenset({"edits"})
_ALLOWED_EDIT_FIELDS = frozenset({"file_path", "old_string", "new_string", "occurrence"})
_REQUIRED_EDIT_FIELDS = frozenset({"file_path", "old_string", "new_string"})

_FENCE_RE = re.compile(
    r"```" + re.escape(FENCE_LANGUAGE) + r"[ \t]*\r?\n(.*?)\r?\n?```",
    re.DOTALL,
)
_ANY_FENCE_OPEN_RE = re.compile(r"```" + re.escape(FENCE_LANGUAGE) + r"\b")


class PatchSetError(Exception):
    """Raised for any malformed, unsafe or unapplicable patch proposal."""


# --------------------------------------------------------------------------- #
# Schema
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class PatchEdit:
    file_path: str
    old_string: str
    new_string: str
    #: 1-based occurrence selector. ``None`` means "must match exactly once".
    occurrence: int | None = None


@dataclass(frozen=True)
class PatchSet:
    edits: tuple[PatchEdit, ...]


@dataclass(frozen=True)
class PlannedWrite:
    """A fully resolved, in-memory result for one target file."""

    path: Path
    original_text: str
    new_text: str
    replacements: int


@dataclass(frozen=True)
class ApplyEvidence:
    applied: bool
    files: tuple[str, ...]
    replacements: int
    detail: str


# --------------------------------------------------------------------------- #
# Fence extraction + parsing (fail-closed)
# --------------------------------------------------------------------------- #


def extract_fenced_payload(text: str) -> str:
    """Return the single ``local-patch-set`` fence body.

    Rejects zero fences, multiple fences, and any non-whitespace prose outside
    the fence. Prose outside the fence is rejected rather than ignored so a
    proposal can never be partially interpreted.
    """
    raw = text or ""
    opens = len(_ANY_FENCE_OPEN_RE.findall(raw))
    matches = list(_FENCE_RE.finditer(raw))

    if opens == 0:
        raise PatchSetError(
            f"no ```{FENCE_LANGUAGE} fence found in model output"
        )
    if opens > len(matches):
        raise PatchSetError("unterminated local-patch-set fence")
    if len(matches) > 1:
        raise PatchSetError(
            f"expected exactly one ```{FENCE_LANGUAGE} fence, found {len(matches)}"
        )

    match = matches[0]
    before = raw[: match.start()].strip()
    after = raw[match.end():].strip()
    if before:
        raise PatchSetError("unexpected prose before the local-patch-set fence")
    if after:
        raise PatchSetError("unexpected prose after the local-patch-set fence")
    return match.group(1)


def parse_patch_set(text: str) -> PatchSet:
    """Parse model output into a typed PatchSet. Fails closed."""
    payload = extract_fenced_payload(text)

    payload_bytes = len(payload.encode("utf-8"))
    if payload_bytes > MAX_PAYLOAD_BYTES:
        raise PatchSetError(
            f"proposal payload exceeds maximum {MAX_PAYLOAD_BYTES} bytes "
            f"(got {payload_bytes})"
        )

    try:
        doc = json.loads(payload)
    except (ValueError, TypeError) as exc:
        raise PatchSetError(
            f"malformed patch-set JSON: {type(exc).__name__}"
        ) from exc

    if not isinstance(doc, dict):
        raise PatchSetError("patch set must be a JSON object")

    unknown = sorted(set(doc) - _ALLOWED_TOP_LEVEL)
    if unknown:
        raise PatchSetError(f"unknown top-level field(s): {unknown}")
    if "edits" not in doc:
        raise PatchSetError("patch set requires an 'edits' array")

    raw_edits = doc["edits"]
    if not isinstance(raw_edits, list):
        raise PatchSetError("'edits' must be an array")
    if not raw_edits:
        raise PatchSetError("'edits' must not be empty")
    if len(raw_edits) > MAX_EDITS:
        raise PatchSetError(
            f"patch set exceeds maximum {MAX_EDITS} edits (got {len(raw_edits)})"
        )

    edits: list[PatchEdit] = []
    for index, item in enumerate(raw_edits):
        edits.append(_parse_edit(item, index))

    _reject_duplicate_edits(edits)

    files = {e.file_path for e in edits}
    if len(files) > MAX_FILES:
        raise PatchSetError(
            f"patch set exceeds maximum {MAX_FILES} unique files (got {len(files)})"
        )

    return PatchSet(edits=tuple(edits))


def _parse_edit(item: Any, index: int) -> PatchEdit:
    where = f"edits[{index}]"
    if not isinstance(item, dict):
        raise PatchSetError(f"{where} must be an object")

    unknown = sorted(set(item) - _ALLOWED_EDIT_FIELDS)
    if unknown:
        raise PatchSetError(f"{where} has unknown field(s): {unknown}")
    missing = sorted(_REQUIRED_EDIT_FIELDS - set(item))
    if missing:
        raise PatchSetError(f"{where} is missing required field(s): {missing}")

    for key in ("file_path", "old_string", "new_string"):
        if not isinstance(item[key], str):
            raise PatchSetError(f"{where}.{key} must be a string")

    file_path = item["file_path"]
    old_string = item["old_string"]
    new_string = item["new_string"]

    if not file_path.strip():
        raise PatchSetError(f"{where}.file_path must be non-empty")
    if old_string == "":
        raise PatchSetError(f"{where}.old_string must be non-empty")

    new_bytes = len(new_string.encode("utf-8"))
    if new_bytes > MAX_NEW_STRING_BYTES:
        raise PatchSetError(
            f"{where}.new_string exceeds maximum {MAX_NEW_STRING_BYTES} bytes "
            f"(got {new_bytes})"
        )

    occurrence = item.get("occurrence")
    if occurrence is not None:
        if isinstance(occurrence, bool) or not isinstance(occurrence, int):
            raise PatchSetError(f"{where}.occurrence must be an integer")
        if occurrence < 1:
            raise PatchSetError(f"{where}.occurrence must be >= 1")

    return PatchEdit(
        file_path=file_path,
        old_string=old_string,
        new_string=new_string,
        occurrence=occurrence,
    )


def _reject_duplicate_edits(edits: Iterable[PatchEdit]) -> None:
    seen: set[tuple[str, str, int | None]] = set()
    for edit in edits:
        key = (_normalize_key(edit.file_path), edit.old_string, edit.occurrence)
        if key in seen:
            raise PatchSetError(
                "duplicate edit: same file_path and old_string proposed twice"
            )
        seen.add(key)


def _normalize_key(path: str) -> str:
    return os.path.normcase(os.path.normpath(path))


# --------------------------------------------------------------------------- #
# Path containment
# --------------------------------------------------------------------------- #


def resolve_allowed_paths(allowed_files: Iterable[str | os.PathLike[str]]) -> dict[str, Path]:
    """Map normalized real paths -> resolved Path for the task allowlist."""
    resolved: dict[str, Path] = {}
    for item in allowed_files:
        p = Path(item)
        real = Path(os.path.realpath(str(p)))
        resolved[_normalize_key(str(real))] = real
    return resolved


def _resolve_target(file_path: str, allowed: dict[str, Path]) -> Path:
    if "\x00" in file_path:
        raise PatchSetError("file_path contains a NUL byte")

    raw = Path(file_path)
    if not raw.is_absolute():
        raise PatchSetError(
            f"file_path must be absolute: {file_path!r}"
        )
    if ".." in raw.parts:
        raise PatchSetError(f"path traversal is not permitted: {file_path!r}")

    # realpath resolves symlinks; a symlink pointing outside the allowlist
    # therefore fails the allowlist check below rather than escaping it.
    real = Path(os.path.realpath(file_path))
    key = _normalize_key(str(real))
    if key not in allowed:
        raise PatchSetError(
            f"file is not in the task allowlist: {file_path!r}"
        )
    return real


# --------------------------------------------------------------------------- #
# Validation / planning (reads only)
# --------------------------------------------------------------------------- #


def plan_patch_set(
    patch_set: PatchSet,
    *,
    allowed_files: Iterable[str | os.PathLike[str]],
) -> tuple[PlannedWrite, ...]:
    """Validate every edit and build every resulting file in memory.

    Performs no writes. Raises PatchSetError if ANY edit is invalid, so the
    caller can guarantee all-or-nothing semantics.
    """
    allowed = resolve_allowed_paths(allowed_files)

    originals: dict[str, str] = {}
    targets: dict[str, Path] = {}
    order: list[str] = []
    # Resolved spans per file: (start, end, new_string, edit_index)
    spans: dict[str, list[tuple[int, int, str, int]]] = {}

    # Pass 1 -- resolve every edit against the ORIGINAL file contents. All
    # old_strings refer to the file as it exists on disk, never to an
    # intermediate state produced by a sibling edit in the same set. This
    # makes a patch set order-independent and lets genuine overlaps be
    # reported as overlaps rather than as a confusing "not found".
    for index, edit in enumerate(patch_set.edits):
        target = _resolve_target(edit.file_path, allowed)
        key = _normalize_key(str(target))

        if key not in originals:
            if not target.is_file():
                raise PatchSetError(f"target file does not exist: {edit.file_path!r}")
            data = target.read_bytes()
            if b"\x00" in data:
                raise PatchSetError(f"binary files are not supported: {edit.file_path!r}")
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise PatchSetError(
                    f"target file is not valid UTF-8: {edit.file_path!r} ({exc.reason})"
                ) from exc
            originals[key] = text
            targets[key] = target
            order.append(key)
            spans[key] = []

        original = originals[key]
        occurrences = _find_all(original, edit.old_string)
        where = f"edits[{index}]"

        if not occurrences:
            raise PatchSetError(
                f"{where}.old_string was not found in {edit.file_path!r}"
            )

        if edit.occurrence is None:
            if len(occurrences) > 1:
                raise PatchSetError(
                    f"{where}.old_string is not unique in {edit.file_path!r} "
                    f"({len(occurrences)} occurrences); supply an explicit "
                    f"'occurrence' selector or a longer old_string"
                )
            start = occurrences[0]
        else:
            if edit.occurrence > len(occurrences):
                raise PatchSetError(
                    f"{where}.occurrence {edit.occurrence} exceeds the "
                    f"{len(occurrences)} occurrence(s) present in {edit.file_path!r}"
                )
            start = occurrences[edit.occurrence - 1]

        end = start + len(edit.old_string)
        for prev_start, prev_end, _new, prev_index in spans[key]:
            if start < prev_end and prev_start < end:
                raise PatchSetError(
                    f"{where} overlaps edits[{prev_index}] in {edit.file_path!r}"
                )
        spans[key].append((start, end, edit.new_string, index))

    # Pass 2 -- build each resulting file in one right-to-left sweep, so
    # earlier offsets stay valid while splicing.
    planned_list: list[PlannedWrite] = []
    for key in order:
        text = originals[key]
        for start, end, new_string, _index in sorted(spans[key], reverse=True):
            text = text[:start] + new_string + text[end:]
        planned_list.append(
            PlannedWrite(
                path=targets[key],
                original_text=originals[key],
                new_text=text,
                replacements=len(spans[key]),
            )
        )

    planned = tuple(planned_list)
    _validate_syntax_where_safe(planned)
    return planned


def _find_all(haystack: str, needle: str) -> list[int]:
    out: list[int] = []
    start = 0
    while True:
        idx = haystack.find(needle, start)
        if idx < 0:
            return out
        out.append(idx)
        start = idx + 1  # allow detection of overlapping occurrences


def _validate_syntax_where_safe(planned: Iterable[PlannedWrite]) -> None:
    """In-process syntax checks only, for formats we can parse without a shell.

    JSON and Python are validated here. PowerShell is deliberately NOT
    validated in this module: doing so would require invoking an external
    interpreter, which this execution boundary does not do. PowerShell parsing
    is performed by the supervisor after application (documented, not claimed
    as part of pre-application validation).
    """
    for item in planned:
        suffix = item.path.suffix.lower()
        if suffix == ".json":
            try:
                json.loads(item.new_text)
            except (ValueError, TypeError) as exc:
                raise PatchSetError(
                    f"resulting JSON is invalid for {item.path.name}: "
                    f"{type(exc).__name__}"
                ) from exc
        elif suffix == ".py":
            import ast

            try:
                ast.parse(item.new_text)
            except SyntaxError as exc:
                raise PatchSetError(
                    f"resulting Python is invalid for {item.path.name}: {exc.msg}"
                ) from exc


# --------------------------------------------------------------------------- #
# Atomic application
# --------------------------------------------------------------------------- #


def _write_exact(path: Path, text: str) -> None:
    """Write UTF-8 with no newline translation, preserving CRLF byte-for-byte."""
    path.write_bytes(text.encode("utf-8"))


def apply_planned_writes(
    planned: Iterable[PlannedWrite],
    *,
    _writer=None,
) -> ApplyEvidence:
    """Apply every planned write, restoring all files if any write fails.

    ``_writer`` is a seam for deterministic rollback testing only.
    """
    writer = _writer or _write_exact
    items = list(planned)
    written: list[PlannedWrite] = []
    try:
        for item in items:
            writer(item.path, item.new_text)
            written.append(item)
    except Exception as exc:  # noqa: BLE001 - rollback then re-raise as typed
        restore_errors: list[str] = []
        for done in reversed(written):
            try:
                _write_exact(done.path, done.original_text)
            except Exception as restore_exc:  # noqa: BLE001
                restore_errors.append(f"{done.path.name}: {restore_exc}")
        detail = (
            f"write failed for {items[len(written)].path.name}: "
            f"{type(exc).__name__}: {exc}; rolled back {len(written)} file(s)"
        )
        if restore_errors:
            detail += f"; ROLLBACK INCOMPLETE: {restore_errors}"
        raise PatchSetError(detail) from exc

    return ApplyEvidence(
        applied=True,
        files=tuple(i.path.name for i in items),
        replacements=sum(i.replacements for i in items),
        detail=(
            "applied "
            + ", ".join(f"{i.path.name}={i.replacements}" for i in items)
        ),
    )


def apply_patch_text(
    text: str,
    *,
    allowed_files: Iterable[str | os.PathLike[str]],
) -> ApplyEvidence:
    """End-to-end: parse -> validate/plan -> atomically apply."""
    patch_set = parse_patch_set(text)
    planned = plan_patch_set(patch_set, allowed_files=allowed_files)
    return apply_planned_writes(planned)
