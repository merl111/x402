"""Export the pydantic models of the x402 Python SDK as JSON Schema.

usage: pydantic_export.py SEARCH_PATH PACKAGE GLOB [GLOB ...]

Imports every module under SEARCH_PATH/PACKAGE whose path (relative to
SEARCH_PATH) matches one of the globs, and prints
{"schemas": {"module.Model": schema}, "errors": {"module": "message"}}.
Only models defined in the module itself are exported (not re-exports).
Run with: uvx --with pydantic --with nest-asyncio --with typing_extensions python -I ...
"""

import fnmatch
import importlib
import inspect
import json
import re
import os
import sys
import warnings


def main() -> int:
    if len(sys.argv) < 4:
        print(__doc__, file=sys.stderr)
        return 2
    search, package, globs = sys.argv[1], sys.argv[2], sys.argv[3:]
    sys.path.insert(0, os.path.abspath(search))
    warnings.simplefilter("ignore")
    from pydantic import BaseModel

    modules = []
    root = os.path.join(search, package)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in ("tests", "test", "__pycache__", "legacy"))
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            rel = os.path.relpath(os.path.join(dirpath, fn), search).replace(os.sep, "/")
            if any(fnmatch.fnmatch(rel, g) for g in globs):
                mod = rel[:-3].replace("/", ".")
                if mod.endswith(".__init__"):
                    mod = mod[: -len(".__init__")]
                modules.append(mod)

    schemas, errors = {}, {}
    for name in modules:
        try:
            mod = importlib.import_module(name)
        except Exception as e:  # optional chain dependencies may be missing
            errors[name] = f"{type(e).__name__}: {e}"[:300]
            continue
        for attr in sorted(vars(mod)):
            cls = getattr(mod, attr)
            if not isinstance(cls, type) or not issubclass(cls, BaseModel) or cls is BaseModel:
                continue
            if cls.__module__ != mod.__name__ or attr.startswith("_"):
                continue
            if getattr(cls, "__pydantic_generic_metadata__", {}).get("parameters"):
                continue
            try:
                cls.model_rebuild()
                schemas[f"{name}.{attr}"] = cls.model_json_schema(by_alias=True, mode="validation")
            except Exception as e:
                errors[f"{name}.{attr}"] = f"{type(e).__name__}: {e}"[:300]
    # Source positions: annotate every model node (matched by its pydantic title) and its fields.
    root_abs = os.path.abspath(search)
    index = {}
    for name in modules:
        mod = sys.modules.get(name)
        if not mod:
            continue
        for attr, cls in vars(mod).items():
            if isinstance(cls, type) and issubclass(cls, BaseModel) and cls is not BaseModel and cls.__module__ == name:
                index.setdefault(cls.__name__, cls)

    def where(cls):
        try:
            lines, start = inspect.getsourcelines(cls)
            path = os.path.relpath(inspect.getsourcefile(cls), root_abs).replace(os.sep, "/")
        except (OSError, TypeError):
            return None, {}
        fields = {}
        for fname, info in cls.model_fields.items():
            pat = re.compile(r"^\s+" + re.escape(fname) + r"\s*:")
            for i, l in enumerate(lines):
                if pat.match(l):
                    fields[info.alias or fname] = start + i
                    fields.setdefault(fname, start + i)
                    break
        return {"path": path, "line": start}, fields

    cache = {}

    def annotate(node):
        if isinstance(node, dict):
            cls = index.get(node.get("title")) if "properties" in node else None
            if cls is not None:
                if cls not in cache:
                    cache[cls] = where(cls)
                loc, fields = cache[cls]
                if loc:
                    node["x-source"] = {"file": prefix + loc["path"], "line": loc["line"]}
                    for k, v in node["properties"].items():
                        if isinstance(v, dict) and k in fields:
                            v["x-source"] = {"file": prefix + loc["path"], "line": fields[k]}
            for v in node.values():
                annotate(v)
        elif isinstance(node, list):
            for v in node:
                annotate(v)

    prefix = (os.environ.get("SOURCE_PREFIX", "").rstrip("/") + "/") if os.environ.get("SOURCE_PREFIX") else ""
    for sch in schemas.values():
        annotate(sch)
    print(json.dumps({"schemas": schemas, "errors": errors}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
