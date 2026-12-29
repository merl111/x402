/**
 * The two Go programs the checks call, in <tool>/.tools/bin: wireschema (from
 * gotools/) and apidiff. Built before any PR code runs and outside the
 * sandbox, where the tool's directory is read-only.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { haveGo, run } from "./git.ts";

/** Same version as in .github/workflows/labeler-analyze.yml. */
export const APIDIFF = "golang.org/x/exp/cmd/apidiff@v0.0.0-20261206190424-7640f1e0f9bf";

/** Checks (CLI ids) that use the Go tools. */
export const needsGoTools = (checks: Iterable<string>) => [...checks].some(c => ["wire", "api", "api-go"].includes(c));

/** Build what is missing. Returns what went wrong; the checks concerned then end as incomplete. */
export function ensureGoTools(toolRoot: string): string[] {
  if (!haveGo()) return ["no Go toolchain on PATH: the Go API and Go struct checks cannot run"];
  const problems: string[] = [];
  const bin = path.join(toolRoot, ".tools", "bin");
  const why = (r: { stderr: string }) => r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300);
  if (!process.env.PR_CHECKS_WIRESCHEMA) {
    // Always: a cached build takes well under a second, and an old binary would not match gotools/.
    const r = run("go", ["build", "-o", path.join(bin, "wireschema"), "./wireschema"], { cwd: path.join(toolRoot, "gotools") });
    if (r.code !== 0) problems.push(`could not build gotools/wireschema: ${why(r)}`);
  }
  if (!process.env.PR_CHECKS_APIDIFF && !existsSync(path.join(bin, "apidiff"))) {
    const r = run("go", ["install", APIDIFF], { env: { ...process.env, GOBIN: bin } });
    if (r.code !== 0) problems.push(`could not install apidiff: ${why(r)}`);
  }
  return problems;
}
