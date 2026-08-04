"""Unit tests for the server-side create-only Write path/content boundary.

Exercises app.coding_write_tool directly against a real temporary directory
standing in for a worktree root -- these are real filesystem operations, not
mocks, so the atomic-create and path-confinement guarantees are proven
against the actual OS, not an assumption about it.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from app.coding_write_tool import (
    MAX_WRITE_CONTENT_BYTES,
    WriteRejected,
    create_file_create_only,
    normalized_relative_path,
    resolve_confined_write_path,
)


@pytest.fixture
def worktree(tmp_path: Path) -> Path:
    root = tmp_path / "worktree"
    (root / "src" / "core").mkdir(parents=True)
    (root / "src" / "core" / "existing.ts").write_text("export const x = 1;\n", encoding="utf-8")
    (root / "src" / "core" / "empty_existing.ts").write_text("", encoding="utf-8")
    return root


# --- successful creation --------------------------------------------------


def test_creates_new_file_with_exact_content(worktree: Path) -> None:
    resolved, byte_count = create_file_create_only(
        file_path="src/core/new_file.ts",
        content="export const y = 2;\n",
        worktree_root=worktree,
    )
    assert resolved.read_bytes() == b"export const y = 2;\n"
    assert byte_count == len(b"export const y = 2;\n")


def test_creates_empty_file(worktree: Path) -> None:
    resolved, byte_count = create_file_create_only(
        file_path="src/core/new_empty.ts", content="", worktree_root=worktree
    )
    assert resolved.exists()
    assert resolved.read_bytes() == b""
    assert byte_count == 0


def test_nested_nonexistent_new_path_with_existing_parent(worktree: Path) -> None:
    resolved, _ = create_file_create_only(
        file_path="src/core/new_test.test.ts", content="ok", worktree_root=worktree
    )
    assert resolved.parent == (worktree / "src" / "core").resolve()


def test_forward_and_backward_slash_separators_both_resolve_safely(worktree: Path) -> None:
    resolved_fwd, _ = create_file_create_only(
        file_path="src/core/via_forward.ts", content="a", worktree_root=worktree
    )
    resolved_back, _ = create_file_create_only(
        file_path="src\\core\\via_back.ts", content="b", worktree_root=worktree
    )
    assert resolved_fwd.parent == resolved_back.parent == (worktree / "src" / "core").resolve()


def test_evidence_normalized_path_and_byte_count(worktree: Path) -> None:
    resolved, byte_count = create_file_create_only(
        file_path="src/core/evidence.ts", content="hello", worktree_root=worktree
    )
    assert normalized_relative_path(resolved, worktree_root=worktree) == "src/core/evidence.ts"
    assert byte_count == 5


def test_created_file_is_readable_afterward(worktree: Path) -> None:
    resolved, _ = create_file_create_only(
        file_path="src/core/readable.ts", content="content-to-read", worktree_root=worktree
    )
    assert resolved.read_text(encoding="utf-8") == "content-to-read"


def test_created_file_is_a_plain_writable_file_editable_afterward(worktree: Path) -> None:
    resolved, _ = create_file_create_only(
        file_path="src/core/editable.ts", content="v1", worktree_root=worktree
    )
    assert resolved.is_file()
    # A subsequent Edit needs a plain, non-read-only file to open for writing.
    resolved.write_text("v2", encoding="utf-8")
    assert resolved.read_text(encoding="utf-8") == "v2"


def test_absolute_path_inside_worktree_is_accepted(worktree: Path) -> None:
    absolute = str((worktree / "src" / "core" / "abs_created.ts").resolve())
    resolved, _ = create_file_create_only(
        file_path=absolute, content="abs", worktree_root=worktree
    )
    assert resolved.read_text(encoding="utf-8") == "abs"


# --- existing-file protection ---------------------------------------------


def test_existing_source_file_cannot_be_overwritten(worktree: Path) -> None:
    target = worktree / "src" / "core" / "existing.ts"
    original = target.read_bytes()
    with pytest.raises(WriteRejected, match="already exists"):
        create_file_create_only(
            file_path="src/core/existing.ts", content="clobbered", worktree_root=worktree
        )
    assert target.read_bytes() == original


def test_existing_empty_file_cannot_be_overwritten(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="already exists"):
        create_file_create_only(
            file_path="src/core/empty_existing.ts", content="clobbered", worktree_root=worktree
        )
    assert (worktree / "src" / "core" / "empty_existing.ts").read_bytes() == b""


def test_repeated_identical_create_call_is_rejected_on_second_attempt(worktree: Path) -> None:
    create_file_create_only(
        file_path="src/core/once.ts", content="first", worktree_root=worktree
    )
    with pytest.raises(WriteRejected, match="already exists"):
        create_file_create_only(
            file_path="src/core/once.ts", content="first", worktree_root=worktree
        )


def test_race_safe_create_rejects_a_destination_that_appears_after_validation(
    worktree: Path,
) -> None:
    # Validate as if this were the first, safe call -- then have something
    # else win the race and create the file before the atomic create runs.
    resolved = resolve_confined_write_path("src/core/raced.ts", worktree_root=worktree)
    resolved.write_text("raced-in-first", encoding="utf-8")

    with pytest.raises(WriteRejected, match="already exists"):
        create_file_create_only(
            file_path="src/core/raced.ts", content="attacker-or-late-writer", worktree_root=worktree
        )
    assert resolved.read_text(encoding="utf-8") == "raced-in-first"


# --- path confinement -------------------------------------------------


def test_dotdot_traversal_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="traversal"):
        create_file_create_only(
            file_path="../outside.ts", content="x", worktree_root=worktree
        )


def test_absolute_drive_path_outside_worktree_rejected(worktree: Path, tmp_path: Path) -> None:
    outside = tmp_path / "elsewhere.ts"
    with pytest.raises(WriteRejected, match="escapes"):
        create_file_create_only(
            file_path=str(outside), content="x", worktree_root=worktree
        )
    assert not outside.exists()


def test_drive_relative_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="drive-relative"):
        create_file_create_only(
            file_path="C:evil.ts", content="x", worktree_root=worktree
        )


def test_unc_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="UNC"):
        create_file_create_only(
            file_path=r"\\some-server\share\evil.ts", content="x", worktree_root=worktree
        )


def test_alternate_data_stream_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="alternate data stream"):
        create_file_create_only(
            file_path="src/core/existing.ts:hidden", content="x", worktree_root=worktree
        )


def test_directory_target_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="directory"):
        create_file_create_only(
            file_path="src/core", content="x", worktree_root=worktree
        )


def test_trailing_separator_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="directory"):
        create_file_create_only(
            file_path="src/core/newdir/", content="x", worktree_root=worktree
        )


def test_missing_parent_directory_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="parent directory does not exist"):
        create_file_create_only(
            file_path="src/nonexistent_dir/file.ts", content="x", worktree_root=worktree
        )


@pytest.mark.parametrize(
    "name",
    ["CON.ts", "NUL", "nested/COM1.txt", "prn.log"],
)
def test_reserved_windows_device_name_rejected(worktree: Path, name: str) -> None:
    with pytest.raises(WriteRejected, match="reserved Windows device name"):
        create_file_create_only(file_path=name, content="x", worktree_root=worktree)


def test_cross_session_worktree_path_rejected(worktree: Path, tmp_path: Path) -> None:
    other_worktree = tmp_path / "other-session-worktree"
    (other_worktree / "src").mkdir(parents=True)
    escape_attempt = str((other_worktree / "src" / "planted.ts"))
    with pytest.raises(WriteRejected, match="escapes"):
        create_file_create_only(
            file_path=escape_attempt, content="x", worktree_root=worktree
        )
    assert not Path(escape_attempt).exists()


def test_junction_escape_is_rejected(worktree: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside_target"
    outside.mkdir()
    link = worktree / "src" / "linked_out"
    result = subprocess.run(
        ["cmd.exe", "/c", "mklink", "/J", str(link), str(outside)],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        pytest.skip(f"could not create a junction on this host: {result.stderr.strip()}")
    try:
        with pytest.raises(WriteRejected, match="escapes"):
            create_file_create_only(
                file_path="src/linked_out/via_junction.ts",
                content="x",
                worktree_root=worktree,
            )
        assert not (outside / "via_junction.ts").exists()
    finally:
        # Junctions delete like empty directories; do not follow into target.
        os.rmdir(link)


# --- content and size limits ----------------------------------------------


def test_oversized_content_rejected(worktree: Path) -> None:
    huge = "a" * (MAX_WRITE_CONTENT_BYTES + 1)
    with pytest.raises(WriteRejected, match="exceeds maximum size"):
        create_file_create_only(
            file_path="src/core/huge.ts", content=huge, worktree_root=worktree
        )
    assert not (worktree / "src" / "core" / "huge.ts").exists()


def test_content_at_exact_limit_is_accepted(worktree: Path) -> None:
    exact = "a" * MAX_WRITE_CONTENT_BYTES
    resolved, byte_count = create_file_create_only(
        file_path="src/core/exact.ts", content=exact, worktree_root=worktree
    )
    assert byte_count == MAX_WRITE_CONTENT_BYTES
    assert resolved.stat().st_size == MAX_WRITE_CONTENT_BYTES


def test_nul_byte_in_content_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="NUL byte"):
        create_file_create_only(
            file_path="src/core/has_nul_content.ts", content="a\x00b", worktree_root=worktree
        )


def test_nul_byte_in_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="NUL byte"):
        create_file_create_only(
            file_path="src/core/nul\x00.ts", content="x", worktree_root=worktree
        )


def test_non_string_content_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="content must be a string"):
        create_file_create_only(
            file_path="src/core/bad_content.ts", content=b"binary", worktree_root=worktree
        )


def test_missing_content_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="content must be a string"):
        create_file_create_only(
            file_path="src/core/missing_content.ts", content=None, worktree_root=worktree
        )


def test_missing_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="file_path must be a string"):
        create_file_create_only(file_path=None, content="x", worktree_root=worktree)


def test_empty_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="must not be empty"):
        create_file_create_only(file_path="", content="x", worktree_root=worktree)


def test_non_string_path_rejected(worktree: Path) -> None:
    with pytest.raises(WriteRejected, match="file_path must be a string"):
        create_file_create_only(file_path=42, content="x", worktree_root=worktree)


# --- session isolation ------------------------------------------------


def test_two_worktree_roots_do_not_cross_contaminate(tmp_path: Path) -> None:
    root_a = tmp_path / "session_a"
    root_b = tmp_path / "session_b"
    root_a.mkdir()
    root_b.mkdir()

    create_file_create_only(file_path="a_only.ts", content="a", worktree_root=root_a)
    with pytest.raises(WriteRejected, match="escapes"):
        create_file_create_only(
            file_path=str(root_a / "a_only.ts"), content="cross", worktree_root=root_b
        )
    assert not (root_b / "a_only.ts").exists()
