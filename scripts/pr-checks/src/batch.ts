#!/usr/bin/env -S npx tsx
/**
 * Run the PR checks on every relevant open PR and build an HTML report.
 *
 *   tsx src/batch.ts [--checks wire,signing,inventory,api-go,api-py] [--with-ts] [--pr 123,456]
 *                    [--max N] [--no-drafts] [--html-only] [--force] [--timeout-min 20] [--no-sandbox]
 *
 * Reads the open PR list with `gh` (read-only), fetches the PR heads into this
 * tool's own clone (refs/x402-pr-checks/pr/N), runs src/cli.ts per PR and
 * writes out/open-prs/report.html. Results are cached per PR head commit, check
 * set and checker version, so a re-run only checks PRs that changed (or all of
 * them after the checker itself changed). --force ignores the cache.
 *
 * The TypeScript API check emits declarations and takes about 5-20 s per PR, so it
 * is off unless --with-ts (or --checks with api-ts / api) is given.
 */
import { defaultRepo } from "./lib/default-repo.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { config } from "../pr-checks.config.ts";
import { git, haveGo, run } from "./lib/git.ts";
import type { Report } from "./lib/report.ts";
import { renderHtml, type PrEntry } from "./html.ts";
import { checkLabels, labelReasons, networksAt, pathLabels, pathRules } from "./lib/labels.ts";
import { haveBwrap } from "./lib/sandbox.ts";

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { values } = parseArgs({
  options: {
    repo: { type: "string", default: defaultRepo(toolRoot) },
    out: { type: "string", default: path.join(toolRoot, "out", "open-prs") },
    checks: { type: "string", default: "wire,signing,inventory,api-go,api-py" },
    "with-ts": { type: "boolean", default: false },
    pr: { type: "string" },
    max: { type: "string" },
    "no-drafts": { type: "boolean", default: false },
    "html-only": { type: "boolean", default: false },
    // The checks execute PR code: run each PR in bubblewrap (src/lib/sandbox.ts) unless --no-sandbox.
    "no-sandbox": { type: "boolean", default: false },
    "timeout-min": { type: "string", default: "20" },
    force: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
  process.exit(0);
}

const repo = path.resolve(values.repo!);
const outDir = path.resolve(values.out!);
const checks = values["with-ts"] ? `${values.checks},api-ts` : values.checks!;
const checkKey = [...new Set(checks.split(",").map(s => s.trim()))].sort().join(",");

const NOT_CHECK_CODE = new Set(["src/lib/labels.ts", "src/ci", "src/html.ts", "src/batch.ts", "src/triage.ts", "src/triage"]);
/** Hash of the checker's own code and config: a changed checker invalidates cached results. */
function toolHash(): string {
  const h = createHash("sha256");
  const add = (p: string) => {
    for (const e of readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(p, e.name);
      // The report page, the batch driver and the triage tags do not change per-PR check results.
      if (NOT_CHECK_CODE.has(path.relative(toolRoot, f))) continue;
      if (e.isDirectory()) add(f);
      else if (/\.(ts|py|go)$/.test(e.name)) h.update(f).update(readFileSync(f));
    }
  };
  for (const d of ["src", "scripts", "gotools"]) add(path.join(toolRoot, d));
  h.update(readFileSync(path.join(toolRoot, "pr-checks.config.ts")));
  return h.digest("hex").slice(0, 16);
}
// Results made without a Go toolchain are re-done once Go is back.
const cacheKey = `${checkKey}@${toolHash()}${haveGo() ? "" : "+nogo"}`;
if (!haveGo()) console.error("WARNING: no Go toolchain on PATH: Go API and Go struct checks are skipped");
mkdirSync(path.join(outDir, "prs"), { recursive: true });

interface GhPr {
  number: number;
  title: string;
  author: { login: string };
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  updatedAt: string;
  url: string;
  additions: number;
  deletions: number;
  files: { path: string }[];
  labels: { name: string }[];
}

const prListFile = path.join(outDir, "open-prs.json");
let prs: GhPr[];
if (values["html-only"] && existsSync(prListFile)) {
  prs = JSON.parse(readFileSync(prListFile, "utf8"));
} else {
  console.error(`Listing open PRs of ${config.batch.repoSlug} …`);
  // The GraphQL query with files is heavy; GitHub answers 502 now and then, so retry with backoff.
  let r = { code: 1, stdout: "", stderr: "" };
  for (let attempt = 1; attempt <= 4; attempt++) {
    r = run("gh", [
      "pr", "list", "-R", config.batch.repoSlug, "--state", "open", "--limit", "2000",
      "--json", "number,title,author,headRefOid,baseRefName,isDraft,updatedAt,url,additions,deletions,files,labels",
    ]);
    if (r.code === 0) break;
    console.error(`  gh pr list failed (attempt ${attempt}): ${r.stderr.trim().split("\n")[0]}`);
    if (attempt < 4) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000 * attempt);
  }
  if (r.code === 0) {
    prs = JSON.parse(r.stdout);
    writeFileSync(prListFile, JSON.stringify(prs));
  } else if (existsSync(prListFile)) {
    console.error("  using the PR list from the previous run");
    prs = JSON.parse(readFileSync(prListFile, "utf8"));
  } else {
    throw new Error(`gh pr list failed: ${r.stderr}`);
  }
}

const relevantRe = config.batch.relevantPaths.map(p => new RegExp(p));
// gh returns at most 100 files per PR; a PR at the cap counts as relevant.
const isRelevant = (p: GhPr) => p.files.length >= 100 || p.files.some(f => relevantRe.some(re => re.test(f.path)));
let todo = prs.filter(isRelevant);
if (values["no-drafts"]) todo = todo.filter(p => !p.isDraft);
if (values.pr) {
  const want = new Set(values.pr.split(",").map(Number));
  todo = prs.filter(p => want.has(p.number));
}
todo.sort((a, b) => b.number - a.number);
if (values.max) todo = todo.slice(0, Number(values.max));
console.error(`${prs.length} open PRs, ${prs.filter(isRelevant).length} touch SDK/spec code, checking ${todo.length} (checks: ${checkKey})`);

// ---------------------------------------------------------------- fetch
if (!values["html-only"]) {
  const bases = [...new Set(todo.map(p => p.baseRefName))];
  console.error(`Fetching ${bases.join(", ")} and ${todo.length} PR heads into ${repo} …`);
  git(repo, "fetch", "--quiet", "origin", ...bases.map(b => `+refs/heads/${b}:refs/remotes/origin/${b}`));
  // Every open PR, not only those checked: the area labels come from the files in git.
  const need = (values.pr ? todo : prs).filter(p => run("git", ["-C", repo, "cat-file", "-e", `${p.headRefOid}^{commit}`]).code !== 0);
  for (let i = 0; i < need.length; i += 40) {
    const chunk = need.slice(i, i + 40);
    const r = run("git", ["-C", repo, "fetch", "--quiet", "origin", ...chunk.map(p => `+refs/pull/${p.number}/head:refs/x402-pr-checks/pr/${p.number}`)]);
    if (r.code !== 0) console.error(`  fetch warning: ${r.stderr.trim().split("\n").slice(-2).join(" ")}`);
  }
}

// ---------------------------------------------------------------- run
const sandbox = !values["no-sandbox"] && haveBwrap();
if (!sandbox) console.error("WARNING: running PR code without a sandbox (no bwrap, or --no-sandbox): it can read this user's files and environment");
// The labels each PR gets on GitHub (src/ci/label.ts): area and network labels
// from its files, plus the mapped check labels.
const labelRules = pathRules(config.labels, networksAt(repo, revParseOr(repo, "origin/main"), config.labels));
/**
 * The PR's changed files as CI sees them (GitHub's PR files: the diff from
 * the merge base, renames with their old path too). From git when the head is
 * fetched: gh lists at most 100 files, and PRs past that lost labels.
 */
const filesCache = new Map<number, string[]>();
function prFiles(p: GhPr): string[] {
  if (filesCache.has(p.number)) return filesCache.get(p.number)!;
  let files = p.files.map(f => f.path);
  const head = run("git", ["-C", repo, "rev-parse", "--verify", "-q", `${p.headRefOid}^{commit}`]);
  const base = head.code === 0 ? run("git", ["-C", repo, "merge-base", `origin/${p.baseRefName}`, p.headRefOid]) : undefined;
  if (base?.code === 0) {
    const d = run("git", ["-C", repo, "diff", "--name-status", "-M", base.stdout.trim(), p.headRefOid]);
    if (d.code === 0) files = d.stdout.split("\n").filter(Boolean).flatMap(l => l.split("\t").slice(1));
  }
  filesCache.set(p.number, files);
  return files;
}
const prLabelsOf = (p: GhPr, report?: Report) =>
  [...new Set([...pathLabels(prFiles(p), labelRules), ...checkLabels(report?.labels ?? [], config.labels)])].sort();
function revParseOr(r: string, ref: string) {
  const x = run("git", ["-C", r, "rev-parse", ref]);
  return x.code === 0 ? x.stdout.trim() : "HEAD";
}
const entries: PrEntry[] = [];
const started = Date.now();
let ran = 0;
for (const [i, p] of todo.entries()) {
  const dir = path.join(outDir, "prs", String(p.number));
  const metaFile = path.join(dir, "meta.json");
  const reportFile = path.join(dir, "report.json");
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, "utf8")) : undefined;
  const cached = !values.force && meta && meta.headSha === p.headRefOid && meta.checks === cacheKey && existsSync(reportFile);

  let error: string | undefined = cached || values["html-only"] ? meta?.error : undefined;
  if (!cached && !values["html-only"]) {
    const t = Date.now();
    process.stderr.write(`[${i + 1}/${todo.length}] #${p.number} ${p.title.slice(0, 60)} … `);
    const r = run(
      path.join(toolRoot, "node_modules", ".bin", "tsx"),
      [
        path.join(toolRoot, "src", "cli.ts"),
        "--repo", repo,
        "--base", `origin/${p.baseRefName}`,
        "--head", p.headRefOid,
        "--checks", checkKey,
        "--out", dir,
        "--work-dir", path.join(toolRoot, ".work", "batch"),
        "--quiet",
        ...(sandbox ? ["--sandbox"] : []),
      ],
      { cwd: toolRoot, timeout: Number(values["timeout-min"]) * 60_000 },
    );
    ran++;
    error = r.code === 0 || r.code === 3 ? undefined : (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").slice(-4).join(" ").slice(0, 600);
    if (r.code === -1 || r.code === null) error = `timed out after ${values["timeout-min"]} min`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(metaFile, JSON.stringify({ headSha: p.headRefOid, checks: cacheKey, error, ranAt: new Date().toISOString(), seconds: (Date.now() - t) / 1000 }));
    process.stderr.write(`${error ? "ERROR" : "ok"} (${((Date.now() - t) / 1000).toFixed(1)}s)\n`);
  }
  const report: Report | undefined = existsSync(reportFile) && !error ? JSON.parse(readFileSync(reportFile, "utf8")) : undefined;
  if (report && report.headSha !== p.headRefOid) error ??= "stale report (head moved); re-run";
  entries.push({
    number: p.number,
    title: p.title,
    author: p.author?.login ?? "?",
    url: p.url,
    isDraft: p.isDraft,
    updatedAt: p.updatedAt,
    baseRef: p.baseRefName,
    additions: p.additions,
    deletions: p.deletions,
    ghLabels: p.labels.map(l => l.name),
    prLabels: prLabelsOf(p, report),
    labelReasons: labelReasons(prFiles(p), labelRules, report, config.labels),
    report,
    error,
  });
}
// PRs without SDK or spec code get no checks, but still their area labels.
for (const p of prs) {
  if (todo.includes(p) || values.pr) continue;
  entries.push({
    number: p.number,
    title: p.title,
    author: p.author?.login ?? "?",
    url: p.url,
    isDraft: p.isDraft,
    updatedAt: p.updatedAt,
    baseRef: p.baseRefName,
    additions: p.additions,
    deletions: p.deletions,
    ghLabels: p.labels.map(l => l.name),
    prLabels: prLabelsOf(p),
    labelReasons: labelReasons(prFiles(p), labelRules, undefined, config.labels),
  });
}

const html = renderHtml({
  generatedAt: new Date().toISOString(),
  repoSlug: config.batch.repoSlug,
  totalOpen: prs.length,
  relevant: prs.filter(isRelevant).length,
  checks: checkKey,
  prs: entries,
  labelColors: { style: config.labels.style, default: config.labels.defaultColor },
});
const htmlFile = path.join(outDir, "report.html");
writeFileSync(htmlFile, html);
writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(entries.map(e => ({ number: e.number, labels: e.prLabels ?? [], checkLabels: e.report?.labels ?? [], error: e.error })), null, 2));
console.error(`\nChecked ${ran} PRs (${todo.length - ran} cached) in ${((Date.now() - started) / 60000).toFixed(1)} min`);
console.error(`Report: ${htmlFile}`);
