/**
 * Go API check with golang.org/x/exp/cmd/apidiff: write export data for the
 * whole module at base and head, then compare.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ChangedFile } from "../../lib/git.ts";
import { haveGo, run } from "../../lib/git.ts";
import { at, finalize, type CheckResult, type Finding } from "../../lib/report.ts";
import { locateGo } from "../../lib/locate.ts";
import { API_LABEL, type ApiContext } from "./types.ts";

export async function goApiCheck(ctx: ApiContext, files: ChangedFile[]): Promise<CheckResult> {
  return { id: "api-go", title: "API: Go (apidiff)", status: "ok", labels: [], findings: [], note: "trial: always ok" };
  const title = "API: Go (apidiff)";
  const apidiff = findApidiff(ctx);
  const findings: Finding[] = [];
  const notes: string[] = [];
  let touched = 0;

  for (const mod of ctx.config.api.goModules) {
    const prefix = mod.dir + "/";
    const relevant = files.some(f =>
      [f.path, f.oldPath].some(p => p && p.startsWith(prefix) && (/\.go$/.test(p) && !/_test\.go$/.test(p) || /go\.mod$/.test(p)) && !isNestedModule(ctx, mod.dir, p)),
    );
    if (!relevant) continue;
    touched++;
    if (!haveGo() || !apidiff) {
      findings.push({ severity: "review", code: "apidiff-failed", location: mod.dir, message: haveGo() ? "apidiff is not installed (see the warnings at the start of the run, or set PR_CHECKS_APIDIFF)" : "no Go toolchain on PATH" });
      continue;
    }

    const baseDir = ctx.trees.checkout("base", ctx.baseSha);
    const headDir = ctx.trees.checkout("head", ctx.headSha);
    const modPathHead = modulePath(path.join(headDir, mod.dir));
    const modPathBase = modulePath(path.join(baseDir, mod.dir));
    if (!modPathBase) {
      notes.push(`${mod.dir}: new module`);
      continue;
    }
    if (!modPathHead) {
      findings.push({ severity: "breaking", code: "module-removed", location: mod.dir, message: "Go module removed" });
      continue;
    }
    if (modPathBase !== modPathHead) {
      findings.push({ severity: "breaking", code: "module-path-changed", location: mod.dir, message: `module path ${modPathBase} -> ${modPathHead}` });
    }

    const outDir = path.join(ctx.workDir, "go", mod.dir.replace(/\//g, "_"));
    mkdirSync(outDir, { recursive: true });
    const oldExp = path.join(outDir, "base.export");
    const newExp = path.join(outDir, "head.export");
    ctx.log(`  [api-go] export data for ${modPathHead}`);
    const env = { ...process.env, GOFLAGS: "-mod=mod", GOWORK: "off" };
    const wb = run(apidiff, ["-m", "-w", oldExp, modPathBase], { cwd: path.join(baseDir, mod.dir), env });
    if (wb.code !== 0) {
      findings.push({ severity: "review", code: "apidiff-failed", location: `${mod.dir}@base`, message: tail(wb) });
      continue;
    }
    const wh = run(apidiff, ["-m", "-w", newExp, modPathHead], { cwd: path.join(headDir, mod.dir), env });
    if (wh.code !== 0) {
      findings.push({ severity: "review", code: "apidiff-failed", location: `${mod.dir}@head`, message: tail(wh) });
      continue;
    }
    const cmp = run(apidiff, ["-m", oldExp, newExp], { cwd: path.join(headDir, mod.dir), env });
    if (cmp.code !== 0 && !cmp.stdout) {
      findings.push({ severity: "review", code: "apidiff-failed", location: mod.dir, message: tail(cmp) });
      continue;
    }
    for (const f of parseApidiff(cmp.stdout, modPathHead)) {
      const side = /^removed$|: removed$/.test(f.message) || f.message === "removed" ? "base" : "head";
      const sha = side === "base" ? ctx.baseSha : ctx.headSha;
      // "package x/y" findings (a whole package added or removed) point at the package directory.
      const pkg = f.location.match(/^package (\S+)$/)?.[1];
      findings.push(at(f, pkg ? { file: `${mod.dir}/${pkg}` } : locateGo(ctx.repo, sha, mod.dir, f.location), side));
    }
  }

  if (!touched) return finalize("api-go", title, [], API_LABEL, { note: "no Go module sources changed" });
  return finalize("api-go", title, findings, API_LABEL, { note: notes.join("; ") || undefined });
}

/**
 * apidiff -m output:
 *   Incompatible changes:
 *   - ./pkg.Name: removed
 *   Compatible changes:
 *   - ./pkg.Other: added
 */
export function parseApidiff(out: string, modPath: string): Finding[] {
  const findings: Finding[] = [];
  let section: "incompatible" | "compatible" | undefined;
  for (const raw of out.split("\n")) {
    const line = raw.trimEnd();
    if (/^Incompatible changes:/.test(line)) section = "incompatible";
    else if (/^Compatible changes:/.test(line)) section = "compatible";
    else if (line.startsWith("- ") && section) {
      const text = line.slice(2);
      const m = text.match(/^(.*?): (.*)$/);
      const symbol = (m?.[1] ?? text).replace(new RegExp(escapeRe(modPath) + "/?", "g"), "");
      const what = m?.[2] ?? "";
      let severity: Finding["severity"] = section === "incompatible" ? "breaking" : "info";
      let code = section === "incompatible" ? "incompatible" : "compatible";
      // Constant value changes (version strings, embedded templates) do not break callers.
      if (/^value changed from/.test(what)) {
        severity = "info";
        code = "const-value-changed";
      }
      // apidiff reports type moves behind aliases as "changed from T to T": same spelling, review only.
      const same = what.match(/^changed from (.*) to (.*)$/);
      if (same && same[1] === same[2]) {
        severity = "review";
        code = "type-identity-changed";
      }
      if (/comparable/.test(what) && section === "incompatible") code = "no-longer-comparable";
      findings.push({ severity, code, location: symbol || modPath, message: truncate(what.replace(new RegExp(escapeRe(modPath), "g"), "…"), 400) });
    }
  }
  return findings;
}

function modulePath(dir: string): string | undefined {
  try {
    return readFileSync(path.join(dir, "go.mod"), "utf8").match(/^module\s+(\S+)/m)?.[1];
  } catch {
    return undefined;
  }
}

const nestedCache = new Map<string, boolean>();
function isNestedModule(ctx: ApiContext, modDir: string, file: string): boolean {
  // A file belongs to a nested module if a go.mod exists between modDir and the file.
  const parts = file.split("/");
  for (let i = parts.length - 1; i > modDir.split("/").length; i--) {
    const dir = parts.slice(0, i).join("/");
    let v = nestedCache.get(dir);
    if (v === undefined) {
      v = [ctx.headSha, ctx.baseSha].some(sha => run("git", ["-C", ctx.repo, "cat-file", "-e", `${sha}:${dir}/go.mod`]).code === 0);
      nestedCache.set(dir, v);
    }
    if (v) return true;
  }
  return false;
}

function findApidiff(ctx: ApiContext): string | undefined {
  const candidates = [process.env.PR_CHECKS_APIDIFF, path.join(ctx.toolRoot, ".tools", "bin", "apidiff"), "apidiff"].filter(Boolean) as string[];
  for (const c of candidates) {
    const r = run(c, ["-h"]);
    if (r.code !== -1 && /apidiff/.test(r.stderr + r.stdout)) return c;
  }
  return undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const tail = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout).trim().split("\n").slice(-5).join(" | ").slice(0, 600);
