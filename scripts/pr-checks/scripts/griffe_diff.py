"""Compare a Python package's public API between two source trees with griffe.

usage: griffe_diff.py PACKAGE OLD_SEARCH_PATH NEW_SEARCH_PATH

Prints JSON: {"breakages": [{"kind", "path", "explanation", "file", "line"}]}.
Loads sources statically (no import of the package), so no dependencies are
needed. Run with: uvx --from griffe python griffe_diff.py ...
"""

import json
import os
import re
import shutil
import sys
import tempfile

import griffe


ANSI = re.compile(r"\x1b\[[0-9;]*m")


def load(package: str, search_path: str, tmp: str):
    """Load a copy of the package that has an __init__.py in every folder.

    griffe skips folders without one (x402/mechanisms), and everything below them.
    """
    src, dest = os.path.join(search_path, package), os.path.join(tmp, package)
    if os.path.isdir(src):
        shutil.copytree(src, dest, symlinks=True, ignore=lambda _, names: [n for n in names if n in ("tests", "test", ".venv", "node_modules", "__pycache__")])
        has_code = set()
        for folder, dirs, files in os.walk(dest, topdown=False):
            if any(f.endswith(".py") for f in files) or any(os.path.join(folder, d) in has_code for d in dirs):
                has_code.add(folder)
                if "__init__.py" not in files:
                    open(os.path.join(folder, "__init__.py"), "w").close()
    return griffe.load(package, search_paths=[tmp], allow_inspection=False, resolve_aliases=False)


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    package, old_path, new_path = sys.argv[1:]
    with tempfile.TemporaryDirectory() as tmp:
        roots = {os.path.join(os.path.realpath(tmp), side): path for side, path in (("old", old_path), ("new", new_path))}
        old, new = (load(package, path, root) for root, path in roots.items())
        out = breakages(old, new, roots)
    print(json.dumps({"breakages": out}))
    return 0


def breakages(old, new, roots: dict) -> list:
    out = []
    for b in griffe.find_breaking_changes(old, new):
        obj = b.obj
        parts = obj.path.split(".")
        # Test modules are not public API.
        if any(p in ("tests", "test", "conftest") or p.startswith("test_") for p in parts):
            continue
        file = str(getattr(obj, "filepath", "") or "")
        for root, path in roots.items():
            if file.startswith(root + os.sep):
                file = path + file[len(root) :]
        out.append(
            {
                "kind": b.kind.value,
                "path": obj.path,
                "explanation": ANSI.sub("", b.explain(style=griffe.ExplanationStyle.ONE_LINE)),
                "file": file,
                "line": getattr(obj, "lineno", None),
            }
        )
    return out


if __name__ == "__main__":
    sys.exit(main())
