"""Server-side create-only file-write validation and execution.

Mirrors the Bash approved-test-command pattern (see
``app.providers.llama_server_coding``): Claude Code's own native ``Write``
tool performs the real, client-side file write, so the only place this
process can be authoritative is *before* a tool_use is ever relayed back to
the client. This module is that gate.

Unlike the Bash boundary (a single, human-pre-approved command string), the
model chooses the destination path and content itself, so there is no exact
string to match against. Safety instead comes from:

- confining the resolved, symlink-followed path to inside the launcher-bound
  worktree root (a process-local trusted value, read once from
  ``SCOUT_CODING_WORKTREE_ROOT`` at startup -- never from a request field);
- rejecting every path shape that could plausibly mean "outside the
  worktree" (absolute-outside, UNC, drive-relative, ``..``, alternate data
  streams, reserved device names, directory targets);
- and, critically, *this process itself* performing the actual create with
  the OS's own atomic exclusive-create semantics (``O_CREAT | O_EXCL``)
  before ever telling Claude Code the call is valid. If the destination
  already exists -- including one created in the instant between two calls
  to this function -- the OS create itself fails atomically; there is no
  separate "check, then create" window for a race to land in.

Claude Code's own native Write will still execute afterward (this process
cannot prevent that -- it does not control the client). Because it receives
the exact same path and content this function already wrote, that second,
client-side write is a same-bytes no-op, not an unauthorized overwrite of
something else.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath

MAX_WRITE_CONTENT_BYTES = 256 * 1024

#: Windows reserved device names -- illegal as a file name (with or without
#: an extension) regardless of directory, on every supported Windows build.
_RESERVED_DEVICE_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)

#: Characters illegal in a Windows path *segment* (excluding the separators
#: '\\' and '/', which are handled structurally, and ':' which is handled
#: separately as the alternate-data-stream / drive-letter check).
_ILLEGAL_SEGMENT_CHARS = frozenset('<>"|?*') | {chr(c) for c in range(0, 32)}


class WriteRejected(Exception):
    """A Write request failed validation or the atomic create itself."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class WriteEvidence:
    """Controller-observed record of one Write attempt, for session logging."""

    requested_path: str
    normalized_path: str | None
    byte_count: int | None
    accepted: bool
    reason: str
    pre_existing: bool | None


def _reject(reason: str) -> None:
    raise WriteRejected(reason)


def _validate_segments(pure: PureWindowsPath) -> None:
    # ``pure.parts`` combines drive+root into a single leading element (e.g.
    # "C:\\") for an absolute path; it is never itself a real path segment
    # and must not be checked as one (it legitimately contains ':').
    anchor = pure.anchor
    for part in pure.parts:
        if part == anchor:
            continue
        if part == "..":
            _reject("path traversal ('..') is not allowed")
        if part == ".":
            continue
        if ":" in part:
            _reject("alternate data stream syntax (':') is not allowed")
        if any(ch in _ILLEGAL_SEGMENT_CHARS for ch in part):
            _reject("path contains a character that is illegal in a Windows file name")
        stem = part.split(".")[0].upper()
        if stem in _RESERVED_DEVICE_NAMES:
            _reject(f"path segment {part!r} is a reserved Windows device name")


def resolve_confined_write_path(raw_path: object, *, worktree_root: Path) -> Path:
    """Resolve a model-supplied ``file_path`` and confine it to the worktree.

    Accepts either an absolute path already rooted inside the worktree
    (Claude Code's native Write tool is documented to send an absolute
    ``file_path``) or a worktree-relative path. Raises :class:`WriteRejected`
    for every shape or escape this feature must refuse.
    """
    if not isinstance(raw_path, str):
        _reject("file_path must be a string")
    if not raw_path:
        _reject("file_path must not be empty")
    if "\x00" in raw_path:
        _reject("file_path contains a NUL byte")
    if raw_path.startswith(("\\\\", "//")):
        _reject("UNC paths are not allowed")
    if raw_path.endswith(("\\", "/")):
        _reject("file_path must not target a directory")

    try:
        pure = PureWindowsPath(raw_path)
    except (ValueError, TypeError) as exc:
        _reject(f"file_path is malformed: {exc}")
        raise  # unreachable, satisfies type-checkers

    if pure.drive and not pure.root:
        _reject("drive-relative paths are not allowed")

    _validate_segments(pure)

    resolved_root = worktree_root.resolve(strict=True)
    if pure.is_absolute():
        candidate = Path(raw_path)
    else:
        candidate = resolved_root / raw_path

    resolved = candidate.resolve(strict=False)

    try:
        relative = resolved.relative_to(resolved_root)
    except ValueError:
        _reject("file_path escapes the bound worktree")
        raise  # unreachable

    if str(relative) == ".":
        _reject("file_path must not be the worktree root itself")

    parent = resolved.parent
    if not parent.is_dir():
        _reject("parent directory does not exist")
    try:
        parent.resolve(strict=True).relative_to(resolved_root)
    except ValueError:
        _reject("parent directory escapes the bound worktree")

    if resolved.is_dir():
        _reject("file_path targets an existing directory")

    return resolved


def _validate_content(raw_content: object) -> bytes:
    if not isinstance(raw_content, str):
        _reject("content must be a string")
    if "\x00" in raw_content:
        _reject("content contains a NUL byte")
    try:
        data = raw_content.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        _reject("content is not valid UTF-8 text")
        raise  # unreachable
    if len(data) > MAX_WRITE_CONTENT_BYTES:
        _reject(f"content exceeds maximum size of {MAX_WRITE_CONTENT_BYTES} bytes")
    return data


def create_file_create_only(
    *, file_path: object, content: object, worktree_root: Path
) -> tuple[Path, int]:
    """Validate and atomically create a new UTF-8 text file.

    Returns ``(resolved_path, byte_count)`` on success. Raises
    :class:`WriteRejected` -- never touching the filesystem -- for any
    validation failure, and for the atomic create itself losing a race
    against a destination that appears between validation and creation.
    """
    resolved = resolve_confined_write_path(file_path, worktree_root=worktree_root)
    data = _validate_content(content)

    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(str(resolved), flags, 0o644)
    except FileExistsError:
        _reject("destination already exists")
        raise  # unreachable
    except OSError as exc:
        _reject(f"failed to create file: {exc}")
        raise  # unreachable

    try:
        os.write(fd, data)
    finally:
        os.close(fd)

    return resolved, len(data)


def normalized_relative_path(resolved: Path, *, worktree_root: Path) -> str:
    resolved_root = worktree_root.resolve(strict=True)
    return resolved.relative_to(resolved_root).as_posix()
