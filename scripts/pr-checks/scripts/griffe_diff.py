"""Compare a Python package's public API between two source trees with griffe.

usage: griffe_diff.py PACKAGE OLD_SEARCH_PATH NEW_SEARCH_PATH

Prints JSON: {"breakages": [{"kind", "path", "explanation", "file", "line"}]}.
Loads sources statically (no import of the package), so no dependencies are
needed. Run with: uvx --from griffe python griffe_diff.py ...
"""

import json
import re
import sys

import griffe


ANSI = re.compile(r"\x1b\[[0-9;]*m")


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    package, old_path, new_path = sys.argv[1:]
    old = griffe.load(package, search_paths=[old_path], allow_inspection=False, resolve_aliases=False)
    new = griffe.load(package, search_paths=[new_path], allow_inspection=False, resolve_aliases=False)
    out = []
    for b in griffe.find_breaking_changes(old, new):
        obj = b.obj
        parts = obj.path.split(".")
        # Test modules are not public API.
        if any(p in ("tests", "test", "conftest") or p.startswith("test_") for p in parts):
            continue
        out.append(
            {
                "kind": b.kind.value,
                "path": obj.path,
                "explanation": ANSI.sub("", b.explain(style=griffe.ExplanationStyle.ONE_LINE)),
                "file": str(getattr(obj, "filepath", "") or ""),
                "line": getattr(obj, "lineno", None),
            }
        )
    print(json.dumps({"breakages": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
