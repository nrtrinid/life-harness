"""Deterministic external executor for structured coding patch proposals (C4C).

Reads a model proposal from a file (or stdin), validates it fail-closed against
an explicit allowlist, and applies it atomically or not at all.

No shell, no subprocess, no Git, no eval. Exit code 0 means the complete patch
set was applied; any non-zero exit means nothing was applied (or, in the rare
partial-write case, that every written file was restored and the failure is
reported).

Usage:
  python apply_patch_set.py --proposal out.txt --allow FILE [--allow FILE ...]
  python apply_patch_set.py --proposal - --allow FILE            # stdin
  python apply_patch_set.py ... --dry-run                        # validate only
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from patch_set import (  # noqa: E402
    PatchSetError,
    apply_planned_writes,
    parse_patch_set,
    plan_patch_set,
)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Apply a structured local patch set.")
    ap.add_argument("--proposal", required=True,
                    help="file containing the model proposal, or '-' for stdin")
    ap.add_argument("--allow", action="append", required=True, default=[],
                    help="an allowed target file (repeatable)")
    ap.add_argument("--dry-run", action="store_true",
                    help="validate and plan only; write nothing")
    ap.add_argument("--json", action="store_true", help="emit JSON evidence")
    args = ap.parse_args(argv)

    if args.proposal == "-":
        text = sys.stdin.read()
    else:
        text = Path(args.proposal).read_text(encoding="utf-8")

    try:
        patch_set = parse_patch_set(text)
        planned = plan_patch_set(patch_set, allowed_files=args.allow)
    except PatchSetError as exc:
        _emit(args.json, {"applied": False, "stage": "validate", "error": str(exc)})
        return 2

    if args.dry_run:
        _emit(args.json, {
            "applied": False,
            "stage": "dry-run",
            "files": [str(p.path) for p in planned],
            "replacements": sum(p.replacements for p in planned),
            "detail": "validated; no write performed",
        })
        return 0

    try:
        evidence = apply_planned_writes(planned)
    except PatchSetError as exc:
        _emit(args.json, {"applied": False, "stage": "apply", "error": str(exc)})
        return 3

    _emit(args.json, {
        "applied": evidence.applied,
        "stage": "apply",
        "files": list(evidence.files),
        "replacements": evidence.replacements,
        "detail": evidence.detail,
    })
    return 0


def _emit(as_json: bool, doc: dict) -> None:
    if as_json:
        print(json.dumps(doc, indent=2))
        return
    if doc.get("applied"):
        print(f"APPLIED: {doc['detail']}")
    else:
        stage = doc.get("stage")
        if stage == "dry-run":
            print(f"VALIDATED (dry run): {doc['replacements']} replacement(s) "
                  f"across {len(doc['files'])} file(s)")
        else:
            print(f"REJECTED [{stage}]: {doc.get('error')}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
