"""Deterministic tests for C4C structured patch proposals.

No GPU, no network, no shell. Every filesystem effect is confined to tmp_path.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import patch_set as ps  # noqa: E402


def fence(doc) -> str:
    body = doc if isinstance(doc, str) else json.dumps(doc)
    return f"```{ps.FENCE_LANGUAGE}\n{body}\n```"


def edit(path, old, new, **kw) -> dict:
    d = {"file_path": str(path), "old_string": old, "new_string": new}
    d.update(kw)
    return d


def mkfile(tmp_path: Path, name: str, text: str) -> Path:
    p = tmp_path / name
    p.write_bytes(text.encode("utf-8"))
    return p


# --------------------------------------------------------------------------- #
# 1-3 happy paths
# --------------------------------------------------------------------------- #


def test_01_one_valid_replacement(tmp_path):
    f = mkfile(tmp_path, "a.txt", "status=before\n")
    ev = ps.apply_patch_text(
        fence({"edits": [edit(f, "status=before", "status=after")]}),
        allowed_files=[f],
    )
    assert ev.applied is True
    assert ev.replacements == 1
    assert f.read_bytes().decode() == "status=after\n"


def test_02_multiple_replacements_one_file(tmp_path):
    f = mkfile(tmp_path, "a.txt", "alpha\nbeta\ngamma\n")
    ev = ps.apply_patch_text(
        fence({"edits": [edit(f, "alpha", "ALPHA"), edit(f, "gamma", "GAMMA")]}),
        allowed_files=[f],
    )
    assert ev.replacements == 2
    assert f.read_bytes().decode() == "ALPHA\nbeta\nGAMMA\n"


def test_03_replacements_across_four_files(tmp_path):
    files = [mkfile(tmp_path, f"f{i}.txt", f"v={i}\n") for i in range(4)]
    ev = ps.apply_patch_text(
        fence({"edits": [edit(f, f"v={i}", f"v={i}{i}") for i, f in enumerate(files)]}),
        allowed_files=files,
    )
    assert ev.replacements == 4
    for i, f in enumerate(files):
        assert f.read_bytes().decode() == f"v={i}{i}\n"


# --------------------------------------------------------------------------- #
# 4-11 count / schema / size limits
# --------------------------------------------------------------------------- #


def test_04_fifth_edit_rejected(tmp_path):
    f = mkfile(tmp_path, "a.txt", "a b c d e\n")
    edits = [edit(f, ch, ch.upper()) for ch in ("a", "b", "c", "d", "e")]
    with pytest.raises(ps.PatchSetError, match="maximum 4 edits"):
        ps.parse_patch_set(fence({"edits": edits}))


def test_05_fifth_file_rejected(tmp_path):
    files = [mkfile(tmp_path, f"f{i}.txt", "x\n") for i in range(5)]
    edits = [edit(f, "x", "y") for f in files]
    # 5 files also means 5 edits; assert the file cap independently at 4 edits
    with pytest.raises(ps.PatchSetError):
        ps.parse_patch_set(fence({"edits": edits}))
    # exactly-4-edits-across-4-files is the boundary that must pass parsing
    ok = ps.parse_patch_set(fence({"edits": edits[:4]}))
    assert len({e.file_path for e in ok.edits}) == 4


def test_06_malformed_json_rejected():
    with pytest.raises(ps.PatchSetError, match="malformed patch-set JSON"):
        ps.parse_patch_set(fence("{not json"))


def test_07_unknown_field_rejected(tmp_path):
    f = tmp_path / "a.txt"
    with pytest.raises(ps.PatchSetError, match="unknown field"):
        ps.parse_patch_set(fence({"edits": [edit(f, "a", "b", mode="overwrite")]}))


def test_07b_unknown_top_level_field_rejected(tmp_path):
    f = tmp_path / "a.txt"
    with pytest.raises(ps.PatchSetError, match="unknown top-level field"):
        ps.parse_patch_set(fence({"edits": [edit(f, "a", "b")], "shell": "rm -rf /"}))


def test_08_missing_field_rejected(tmp_path):
    f = tmp_path / "a.txt"
    with pytest.raises(ps.PatchSetError, match="missing required field"):
        ps.parse_patch_set(
            fence({"edits": [{"file_path": str(f), "old_string": "a"}]})
        )


def test_09_empty_old_string_rejected(tmp_path):
    f = tmp_path / "a.txt"
    with pytest.raises(ps.PatchSetError, match="old_string must be non-empty"):
        ps.parse_patch_set(fence({"edits": [edit(f, "", "b")]}))


def test_10_oversized_new_string_rejected(tmp_path):
    f = tmp_path / "a.txt"
    big = "x" * (ps.MAX_NEW_STRING_BYTES + 1)
    with pytest.raises(ps.PatchSetError, match="new_string exceeds maximum"):
        ps.parse_patch_set(fence({"edits": [edit(f, "a", big)]}))


def test_11_oversized_total_payload_rejected(tmp_path):
    f = tmp_path / "a.txt"
    chunk = "y" * (ps.MAX_NEW_STRING_BYTES - 100)
    edits = [edit(f, f"old{i}", chunk) for i in range(3)]
    with pytest.raises(ps.PatchSetError, match="payload exceeds maximum"):
        ps.parse_patch_set(fence({"edits": edits}))


# --------------------------------------------------------------------------- #
# 12-15 path containment
# --------------------------------------------------------------------------- #


def test_12_missing_file_rejected(tmp_path):
    f = tmp_path / "gone.txt"
    with pytest.raises(ps.PatchSetError, match="does not exist"):
        ps.apply_patch_text(fence({"edits": [edit(f, "a", "b")]}), allowed_files=[f])


def test_13_disallowed_path_rejected(tmp_path):
    allowed = mkfile(tmp_path, "ok.txt", "a\n")
    other = mkfile(tmp_path, "other.txt", "a\n")
    with pytest.raises(ps.PatchSetError, match="not in the task allowlist"):
        ps.apply_patch_text(
            fence({"edits": [edit(other, "a", "b")]}), allowed_files=[allowed]
        )
    assert other.read_bytes().decode() == "a\n"


def test_14_traversal_rejected(tmp_path):
    allowed = mkfile(tmp_path, "ok.txt", "a\n")
    sneaky = tmp_path / "sub" / ".." / ".." / "escape.txt"
    with pytest.raises(ps.PatchSetError, match="traversal|not in the task allowlist"):
        ps.apply_patch_text(
            fence({"edits": [edit(sneaky, "a", "b")]}), allowed_files=[allowed]
        )


def test_14b_relative_path_rejected(tmp_path):
    allowed = mkfile(tmp_path, "ok.txt", "a\n")
    with pytest.raises(ps.PatchSetError, match="must be absolute"):
        ps.apply_patch_text(
            fence({"edits": [edit("ok.txt", "a", "b")]}), allowed_files=[allowed]
        )


def test_15_symlink_escape_rejected(tmp_path):
    outside = mkfile(tmp_path, "outside.txt", "secret\n")
    inside_dir = tmp_path / "workspace"
    inside_dir.mkdir()
    allowed = mkfile(inside_dir, "real.txt", "a\n")
    link = inside_dir / "link.txt"
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError, AttributeError):
        pytest.skip("symlink creation not permitted on this system")

    # The symlink resolves outside the allowlist, so it must be rejected.
    with pytest.raises(ps.PatchSetError, match="not in the task allowlist"):
        ps.apply_patch_text(
            fence({"edits": [edit(link, "secret", "leaked")]}),
            allowed_files=[allowed],
        )
    assert outside.read_bytes().decode() == "secret\n"


# --------------------------------------------------------------------------- #
# 16-19 exact-match semantics
# --------------------------------------------------------------------------- #


def test_16_old_string_absent_rejected(tmp_path):
    f = mkfile(tmp_path, "a.txt", "hello\n")
    with pytest.raises(ps.PatchSetError, match="was not found"):
        ps.apply_patch_text(
            fence({"edits": [edit(f, "nope", "x")]}), allowed_files=[f]
        )
    assert f.read_bytes().decode() == "hello\n"


def test_17_old_string_twice_rejected(tmp_path):
    f = mkfile(tmp_path, "a.txt", "dup\ndup\n")
    with pytest.raises(ps.PatchSetError, match="not unique"):
        ps.apply_patch_text(
            fence({"edits": [edit(f, "dup", "x")]}), allowed_files=[f]
        )
    assert f.read_bytes().decode() == "dup\ndup\n"


def test_17b_occurrence_selector_permits_ambiguous_match(tmp_path):
    f = mkfile(tmp_path, "a.txt", "dup\ndup\n")
    ev = ps.apply_patch_text(
        fence({"edits": [edit(f, "dup", "second", occurrence=2)]}),
        allowed_files=[f],
    )
    assert ev.replacements == 1
    assert f.read_bytes().decode() == "dup\nsecond\n"


def test_17c_occurrence_out_of_range_rejected(tmp_path):
    f = mkfile(tmp_path, "a.txt", "dup\ndup\n")
    with pytest.raises(ps.PatchSetError, match="exceeds the 2 occurrence"):
        ps.apply_patch_text(
            fence({"edits": [edit(f, "dup", "x", occurrence=3)]}), allowed_files=[f]
        )


def test_18_duplicate_edit_rejected(tmp_path):
    f = tmp_path / "a.txt"
    with pytest.raises(ps.PatchSetError, match="duplicate edit"):
        ps.parse_patch_set(
            fence({"edits": [edit(f, "a", "b"), edit(f, "a", "c")]})
        )


def test_19_overlapping_edit_rejected(tmp_path):
    f = mkfile(tmp_path, "a.txt", "abcdef\n")
    with pytest.raises(ps.PatchSetError, match=r"edits\[1\] overlaps edits\[0\]"):
        ps.apply_patch_text(
            fence({"edits": [edit(f, "abcd", "X"), edit(f, "cdef", "Y")]}),
            allowed_files=[f],
        )
    assert f.read_bytes().decode() == "abcdef\n"


# --------------------------------------------------------------------------- #
# 20-21 atomicity and rollback
# --------------------------------------------------------------------------- #


def test_20_no_edits_applied_when_one_member_fails(tmp_path):
    a = mkfile(tmp_path, "a.txt", "keep-a\n")
    b = mkfile(tmp_path, "b.txt", "keep-b\n")
    with pytest.raises(ps.PatchSetError, match="was not found"):
        ps.apply_patch_text(
            fence({"edits": [edit(a, "keep-a", "changed-a"),
                             edit(b, "ABSENT", "changed-b")]}),
            allowed_files=[a, b],
        )
    assert a.read_bytes().decode() == "keep-a\n"
    assert b.read_bytes().decode() == "keep-b\n"


def test_21_rollback_after_simulated_write_failure(tmp_path):
    a = mkfile(tmp_path, "a.txt", "orig-a\n")
    b = mkfile(tmp_path, "b.txt", "orig-b\n")
    patch = ps.parse_patch_set(
        fence({"edits": [edit(a, "orig-a", "new-a"), edit(b, "orig-b", "new-b")]})
    )
    planned = ps.plan_patch_set(patch, allowed_files=[a, b])

    calls = {"n": 0}

    def flaky(path: Path, text: str) -> None:
        calls["n"] += 1
        if calls["n"] == 2:  # second file fails mid-set
            raise OSError("simulated disk failure")
        path.write_bytes(text.encode("utf-8"))

    with pytest.raises(ps.PatchSetError, match="rolled back 1 file"):
        ps.apply_planned_writes(planned, _writer=flaky)

    assert a.read_bytes().decode() == "orig-a\n", "first file must be restored"
    assert b.read_bytes().decode() == "orig-b\n", "second file was never written"


# --------------------------------------------------------------------------- #
# 22-24 encoding / newline / quoting fidelity
# --------------------------------------------------------------------------- #


def test_22_unicode_preserved(tmp_path):
    f = mkfile(tmp_path, "u.txt", "prefix ☃ naïve 日本語 suffix\n")
    ps.apply_patch_text(
        fence({"edits": [edit(f, "naïve", "naïve-Ω")]}), allowed_files=[f]
    )
    assert f.read_bytes().decode("utf-8") == "prefix ☃ naïve-Ω 日本語 suffix\n"


def test_23_crlf_preserved_byte_for_byte(tmp_path):
    f = tmp_path / "crlf.txt"
    f.write_bytes(b"line1\r\nstatus=before\r\nline3\r\n")
    ps.apply_patch_text(
        fence({"edits": [edit(f, "status=before", "status=after")]}),
        allowed_files=[f],
    )
    assert f.read_bytes() == b"line1\r\nstatus=after\r\nline3\r\n"


def test_23b_lf_file_stays_lf(tmp_path):
    f = tmp_path / "lf.txt"
    f.write_bytes(b"a\nb\n")
    ps.apply_patch_text(fence({"edits": [edit(f, "a", "A")]}), allowed_files=[f])
    assert f.read_bytes() == b"A\nb\n"


def test_24_powershell_quotes_and_backslashes_preserved(tmp_path):
    original = "$p = 'C:\\Path With Spaces\\it''s.md'\n$q = \"a\\`nb\"\n"
    f = mkfile(tmp_path, "s.ps1", original)
    ps.apply_patch_text(
        fence({"edits": [edit(f, "C:\\Path With Spaces\\it''s.md",
                              "C:\\Other\\x''y.md")]}),
        allowed_files=[f],
    )
    got = f.read_bytes().decode()
    assert "$p = 'C:\\Other\\x''y.md'" in got
    assert '$q = "a\\`nb"' in got


# --------------------------------------------------------------------------- #
# 25-27 fence discipline and gate
# --------------------------------------------------------------------------- #


def test_25_fence_with_surrounding_prose_rejected(tmp_path):
    f = tmp_path / "a.txt"
    body = fence({"edits": [edit(f, "a", "b")]})
    with pytest.raises(ps.PatchSetError, match="prose before"):
        ps.parse_patch_set("Here is my plan.\n" + body)
    with pytest.raises(ps.PatchSetError, match="prose after"):
        ps.parse_patch_set(body + "\nI have applied this for you.")


def test_25b_surrounding_whitespace_is_tolerated(tmp_path):
    f = mkfile(tmp_path, "a.txt", "a\n")
    body = "\n\n  " + fence({"edits": [edit(f, "a", "b")]}) + "  \n\n"
    ev = ps.apply_patch_text(body, allowed_files=[f])
    assert ev.applied is True


def test_26_multiple_fences_rejected(tmp_path):
    f = tmp_path / "a.txt"
    two = fence({"edits": [edit(f, "a", "b")]}) + "\n" + fence({"edits": [edit(f, "c", "d")]})
    with pytest.raises(ps.PatchSetError, match="exactly one"):
        ps.parse_patch_set(two)


def test_26b_no_fence_rejected():
    with pytest.raises(ps.PatchSetError, match="no ```local-patch-set fence"):
        ps.parse_patch_set('{"edits": []}')


def test_27_gate_off_leaves_prompt_unchanged():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "ai-gateway"))
    from app import coding_real_tools as rt
    from app.config import Settings

    off = rt.build_tool_mode_system("base", tools_exhausted=False)
    on = rt.build_tool_mode_system("base", tools_exhausted=False, structured_patches=True)
    assert "Structured patch mode" not in off
    assert "local-patch-set" not in off
    assert "Structured patch mode" in on
    # default must be OFF
    assert Settings.from_env().enable_structured_coding_patches is False


def test_27b_gate_off_is_the_env_default(monkeypatch):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "ai-gateway"))
    from app.config import Settings

    monkeypatch.delenv("SCOUT_ENABLE_STRUCTURED_CODING_PATCHES", raising=False)
    assert Settings.from_env().enable_structured_coding_patches is False
    monkeypatch.setenv("SCOUT_ENABLE_STRUCTURED_CODING_PATCHES", "1")
    assert Settings.from_env().enable_structured_coding_patches is True


# --------------------------------------------------------------------------- #
# 28-30 boundary preservation and evidence
# --------------------------------------------------------------------------- #


def test_28_existing_read_edit_prompt_path_unchanged():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "ai-gateway"))
    from app import coding_real_tools as rt

    # The Read/Edit tool contract text is untouched by C4C.
    assert rt.ADVERTISED_TOOL_NAMES == frozenset({"Read", "Edit"})
    base = rt.build_tool_mode_system("base", tools_exhausted=False)
    assert "request exactly ONE tool" in base
    assert "Never write a tool result yourself" in base


def _executable_code(path: Path) -> str:
    """Source with comments and docstrings removed, so prose cannot mask or
    falsely trip an execution-primitive scan."""
    import ast

    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef,
                             ast.ClassDef, ast.Module)):
            body = node.body
            if (body and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)):
                body.pop(0)
    return ast.unparse(tree)


@pytest.mark.parametrize("module", ["patch_set.py", "apply_patch_set.py"])
def test_29_no_shell_or_git_execution_primitive(module):
    code = _executable_code(Path(__file__).resolve().parent / module)
    for banned in ("subprocess", "os.system", "popen", "eval(", "exec(",
                   "shutil.rmtree", "shell=True", "__import__"):
        assert banned not in code, (
            f"{module} contains execution-like primitive: {banned!r}"
        )
    # No import of an execution-capable module anywhere in the real code.
    import ast

    tree = ast.parse((Path(__file__).resolve().parent / module).read_text(encoding="utf-8"))
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(a.name.split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    for banned in {"subprocess", "shutil", "socket", "requests", "httpx", "ctypes"}:
        assert banned not in imported, f"{module} imports {banned!r}"


def test_30_evidence_reports_files_and_replacements(tmp_path):
    a = mkfile(tmp_path, "a.txt", "x1 x2\n")
    b = mkfile(tmp_path, "b.txt", "y1\n")
    ev = ps.apply_patch_text(
        fence({"edits": [edit(a, "x1", "X1"), edit(a, "x2", "X2"), edit(b, "y1", "Y1")]}),
        allowed_files=[a, b],
    )
    assert ev.applied is True
    assert set(ev.files) == {"a.txt", "b.txt"}
    assert ev.replacements == 3
    assert "a.txt=2" in ev.detail and "b.txt=1" in ev.detail
    # evidence must match reality
    assert a.read_bytes().decode() == "X1 X2\n"
    assert b.read_bytes().decode() == "Y1\n"


def test_30b_binary_file_rejected(tmp_path):
    f = tmp_path / "bin.dat"
    f.write_bytes(b"abc\x00def")
    with pytest.raises(ps.PatchSetError, match="binary files are not supported"):
        ps.apply_patch_text(fence({"edits": [edit(f, "abc", "xyz")]}), allowed_files=[f])


def test_30c_resulting_json_syntax_validated(tmp_path):
    f = mkfile(tmp_path, "c.json", '{"a": 1}')
    with pytest.raises(ps.PatchSetError, match="resulting JSON is invalid"):
        ps.apply_patch_text(
            fence({"edits": [edit(f, '{"a": 1}', '{"a": ')]}), allowed_files=[f]
        )
    assert f.read_bytes().decode() == '{"a": 1}'
