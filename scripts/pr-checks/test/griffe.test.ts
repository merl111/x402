import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const haveUv = spawnSync("uvx", ["--version"]).status === 0;

it.skipIf(!haveUv)("the Python API check looks into folders without __init__.py", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "griffe-"));
  try {
    for (const [side, body] of [["old", "def a(): ...\ndef b(): ...\n"], ["new", "def a(): ...\n"]]) {
      const dir = path.join(tmp, side, "pkg", "mechanisms", "evm");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(tmp, side, "pkg", "__init__.py"), "");
      writeFileSync(path.join(dir, "__init__.py"), "");
      writeFileSync(path.join(dir, "signer.py"), body);
    }
    const r = spawnSync("uvx", ["--from", "griffe>=1", "python", "-I", "scripts/griffe_diff.py", "pkg", path.join(tmp, "old"), path.join(tmp, "new")], { encoding: "utf8" });
    expect(r.stderr).not.toMatch(/Traceback/);
    expect(JSON.parse(r.stdout).breakages).toMatchObject([{ path: "pkg.mechanisms.evm.signer.b", file: path.join(tmp, "old", "pkg", "mechanisms", "evm", "signer.py"), line: 2 }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);
