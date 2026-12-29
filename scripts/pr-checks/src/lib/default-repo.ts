/**
 * The x402 clone to check when --repo is not given: ./repo next to the tool
 * when it exists (standalone use), else the git repo the tool is vendored in
 * (x402/scripts/pr-checks).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { run } from "./git.ts";

export function defaultRepo(toolRoot: string): string {
  const own = path.join(toolRoot, "repo");
  if (existsSync(own)) return own;
  const r = run("git", ["-C", toolRoot, "rev-parse", "--show-toplevel"]);
  if (r.code === 0 && r.stdout.trim() && path.resolve(r.stdout.trim()) !== path.resolve(toolRoot)) return r.stdout.trim();
  return own;
}
