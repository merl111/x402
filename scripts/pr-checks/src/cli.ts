#!/usr/bin/env -S npx tsx
/**
 * x402 PR checks.
 *
 *   tsx src/cli.ts [--repo PATH] [--base REF] [--head REF] [--checks wire,api,signing]
 *                  (api = api-ts,api-go,api-py; each can be picked on its own)
 *                  [--out DIR] [--fail-on breaking|review|never] [--keep-worktrees] [--force] [--sandbox]
 *
 * Compares merge-base(base, head) with head, like GitHub's "Files changed"
 * view. Writes report.json, report.md, labels.txt and undecided.txt (labels
 * whose check could not run completely) to --out and prints the Markdown to stdout.
 *
 * Checks:
 *   wire     Zod schemas -> JSON Schema diff + payment header names   label: breaking-wire
 *   api      TS (API Extractor), Go (apidiff), Python (griffe)         label: breaking-api
 *   signing  changed files in signing / verification code             label: touches-signing
 *   inventory new payment scheme / new chain mechanism                 labels: new-scheme, new-mechanism
 */
import { defaultRepo } from "./lib/default-repo.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { config } from "../pr-checks.config.ts";
import { changedFiles, mergeBase, revParse, Worktrees } from "./lib/git.ts";
import { errored, toMarkdown, undecidedLabels, type CheckResult, type Report } from "./lib/report.ts";
import { wireCheck } from "./checks/wire/index.ts";
import { signingCheck } from "./checks/signing.ts";
import { inventoryCheck } from "./checks/inventory.ts";
import { tsApiCheck, warmTsCache } from "./checks/api/ts.ts";
import { goApiCheck } from "./checks/api/go.ts";
import { pythonApiCheck } from "./checks/api/python.ts";
import type { ApiContext } from "./checks/api/types.ts";
import { docsOnlyPlan } from "./lib/docs-only.ts";
import { IN_SANDBOX, haveBwrap, sandboxCommand } from "./lib/sandbox.ts";
import { ensureGoTools, needsGoTools } from "./lib/go-tools.ts";
import { spawnSync } from "node:child_process";

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { values } = parseArgs({
  options: {
    repo: { type: "string", default: defaultRepo(toolRoot) },
    base: { type: "string", default: "origin/main" },
    head: { type: "string", default: "HEAD" },
    checks: { type: "string", default: "wire,api,signing,inventory" },
    out: { type: "string", default: path.join(toolRoot, "out") },
    "work-dir": { type: "string", default: path.join(toolRoot, ".work") },
    "fail-on": { type: "string", default: "never" },
    "keep-worktrees": { type: "boolean", default: false },
    // Run the checks even when the PR only changes Markdown / MDX.
    force: { type: "boolean", default: false },
    // Run inside bubblewrap: the checks execute PR code (src/lib/sandbox.ts).
    sandbox: { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
    // Fill the TypeScript base-report cache for every package at --base, then exit (CI, on push to main).
    "warm-ts-cache": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(
    "usage: tsx src/cli.ts [--repo PATH] [--base REF] [--head REF] [--checks wire,api,signing] [--out DIR] [--fail-on breaking|review|never] [--keep-worktrees]",
  );
  process.exit(0);
}

// Before the sandbox, which cannot write to .tools/. batch.ts does it once for all its runs.
if (!process.env[IN_SANDBOX] && !process.env.PR_CHECKS_GO_TOOLS_DONE && !values["warm-ts-cache"] && needsGoTools(values.checks!.split(",").map(s => s.trim()))) {
  for (const p of ensureGoTools(toolRoot)) console.error(`WARNING: ${p}`);
}

if (values.sandbox && !process.env[IN_SANDBOX]) {
  if (!haveBwrap()) {
    console.error("--sandbox needs bubblewrap (bwrap) on PATH");
    process.exit(2);
  }
  const tsx = path.join(toolRoot, "node_modules", ".bin", "tsx");
  const cmd = sandboxCommand(tsx, process.argv.slice(1), {
    toolRoot,
    repo: path.resolve(values.repo!),
    out: path.resolve(values.out!),
  });
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const log = (m: string) => {
  if (!values.quiet) process.stderr.write(m + "\n");
};

const repo = path.resolve(values.repo!);
const workDir = path.resolve(values["work-dir"]!);
const checks = new Set(values.checks!.split(",").map(s => s.trim()));
if (path.relative(toolRoot, workDir).startsWith("..")) {
  // The wire check imports copied schema sources and relies on node resolving `zod` from this tool.
  console.error(`--work-dir must be inside ${toolRoot}`);
  process.exit(2);
}

if (values["warm-ts-cache"]) {
  const baseSha = revParse(repo, values.base!);
  const trees = new Worktrees(repo, workDir);
  try {
    const t = Date.now();
    const r = await warmTsCache({ repo, baseSha, headSha: baseSha, toolRoot, workDir, trees, config, log });
    log(`  [api-ts] warm: built ${r.built}, already cached ${r.cached} (${((Date.now() - t) / 1000).toFixed(1)}s)${r.error ? `; error: ${r.error}` : ""}`);
    process.exitCode = r.error ? 1 : 0;
  } finally {
    trees.cleanup();
  }
  process.exit();
}

const headSha = revParse(repo, values.head!);
const baseTip = revParse(repo, values.base!);
const baseSha = mergeBase(repo, baseTip, headSha);
const files = changedFiles(repo, baseSha, headSha);
log(`x402-pr-checks: ${values.base} (${baseSha.slice(0, 9)}) -> ${values.head} (${headSha.slice(0, 9)}), ${files.length} changed files`);

const plan = values.force ? { run: [...checks], skipped: [] as string[], reason: undefined } : docsOnlyPlan(files, [...checks]);
const skipped = plan.reason;
if (skipped) log(`  skipped: ${skipped} (--force runs them anyway)`);
const trees = new Worktrees(repo, workDir);
const results: CheckResult[] = [];

async function timed(id: string, title: string, fn: () => Promise<CheckResult> | CheckResult) {
  const t = Date.now();
  log(`- ${title}`);
  let r: CheckResult;
  try {
    r = await fn();
  } catch (e) {
    r = errored(id, title, e);
  }
  r.durationMs = Date.now() - t;
  for (const f of r.findings) {
    f.check = r.id;
    // Tool output names files in the worktrees: show them as paths in the repo.
    for (const side of ["base", "head"]) f.message = f.message.replaceAll(path.join(workDir, side) + path.sep, "");
  }
  log(`  ${r.status} (${r.findings.length} findings, ${(r.durationMs / 1000).toFixed(1)}s)`);
  results.push(r);
}

try {
  for (const c of plan.skipped) checks.delete(c);
  if (checks.has("signing")) {
    await timed("signing", "Signing / verification code", () => signingCheck(repo, baseSha, headSha, files, config.signing));
  }
  if (checks.has("inventory")) {
    await timed("inventory", "New schemes / mechanisms", () => inventoryCheck(repo, baseSha, headSha));
  }
  if (checks.has("wire")) {
    await timed("wire", "Wire format (schemas + headers)", () => wireCheck({ repo, baseSha, headSha, toolRoot, workDir, config, files, trees, log }));
  }
  const ctx: ApiContext = { repo, baseSha, headSha, toolRoot, workDir, trees, config, log };
  const want = (id: string) => checks.has("api") || checks.has(id);
  if (want("api-ts")) await timed("api-ts", "API: TypeScript (API Extractor)", () => tsApiCheck(ctx, files));
  if (want("api-go")) await timed("api-go", "API: Go (apidiff)", () => goApiCheck(ctx, files));
  if (want("api-py")) await timed("api-py", "API: Python (griffe)", () => pythonApiCheck(ctx, files));
} finally {
  if (!values["keep-worktrees"]) trees.cleanup();
}

const labels = [...new Set(results.flatMap(r => r.labels))].sort();
const report: Report = { base: values.base!, head: values.head!, baseSha, headSha, changedFiles: files.length, labels, results, ...(skipped ? { skipped } : {}) };
const md = toMarkdown(report, 40, config.batch.repoSlug);

const out = path.resolve(values.out!);
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
writeFileSync(path.join(out, "report.md"), md);
writeFileSync(path.join(out, "labels.txt"), labels.join("\n") + (labels.length ? "\n" : ""));
const undecided = undecidedLabels(results);
writeFileSync(path.join(out, "undecided.txt"), undecided.join("\n") + (undecided.length ? "\n" : ""));
process.stdout.write(md);

const failOn = values["fail-on"];
const has = (sev: string) => results.some(r => r.findings.some(f => f.severity === sev));
if (failOn === "breaking" && has("breaking")) process.exit(1);
if (failOn === "review" && (has("breaking") || has("review"))) process.exit(1);
if (results.some(r => r.status === "error")) process.exit(3);
