/**
 * Python API check with griffe: load the package statically from both trees
 * and list breaking changes (removed objects, changed signatures, …).
 */
import path from "node:path";
import type { ChangedFile } from "../../lib/git.ts";
import { run } from "../../lib/git.ts";
import { finalize, type CheckResult, type Finding } from "../../lib/report.ts";
import { API_LABEL, type ApiContext } from "./types.ts";

export async function pythonApiCheck(ctx: ApiContext, files: ChangedFile[]): Promise<CheckResult> {
  const title = "API: Python (griffe)";
  const findings: Finding[] = [];
  let touched = 0;

  for (const pkg of ctx.config.api.pythonPackages) {
    const prefix = `${pkg.searchPath}/${pkg.name}/`;
    const relevant = files.some(f =>
      [f.path, f.oldPath].some(p => p && p.startsWith(prefix) && p.endsWith(".py") && !/(^|\/)(tests?|conftest)(\/|\.py$)|\/test_[^/]*\.py$/.test(p.slice(prefix.length))),
    );
    if (!relevant) continue;
    touched++;
    const baseDir = ctx.trees.checkout("base", ctx.baseSha);
    const headDir = ctx.trees.checkout("head", ctx.headSha);
    ctx.log(`  [api-py] griffe ${pkg.name}`);
    const cmd = griffeCommand();
    const r = run(cmd[0], [...cmd.slice(1), path.join(ctx.toolRoot, "scripts", "griffe_diff.py"), pkg.name, path.join(baseDir, pkg.searchPath), path.join(headDir, pkg.searchPath)], {
      cwd: ctx.workDir,
    });
    if (r.code !== 0) {
      findings.push({ severity: "review", code: "griffe-failed", location: pkg.name, message: (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ").slice(0, 500) });
      continue;
    }
    const data = JSON.parse(r.stdout) as { breakages: { kind: string; path: string; explanation: string; file?: string; line?: number }[] };
    for (const b of data.breakages) {
      // "file:line: obj(param): Kind" -> keep the part after the location.
      const detail = b.explanation.replace(/^[^:]*:\d+:\s*/, "");
      const f: Finding = { severity: "breaking", code: slug(b.kind), location: b.path, message: detail };
      // griffe reports the object from whichever tree it lives in: map the absolute path back to the repo.
      const file = b.file ?? "";
      const side = file.startsWith(baseDir + path.sep) ? "base" : "head";
      const rel = path.relative(side === "base" ? baseDir : headDir, file).split(path.sep).join("/");
      findings.push(file && !rel.startsWith("..") ? { ...f, file: rel, line: b.line || undefined, side } : f);
    }
  }
  if (!touched) return finalize("api-py", title, [], API_LABEL, { note: "no Python package sources changed" });
  return finalize("api-py", title, findings, API_LABEL);
}

function griffeCommand(): string[] {
  if (process.env.PR_CHECKS_GRIFFE_PYTHON) return process.env.PR_CHECKS_GRIFFE_PYTHON.split(" ");
  // -I: isolated mode, so nothing from the checked-out tree is imported by accident.
  return ["uvx", "--from", "griffe>=1", "python", "-I"];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
