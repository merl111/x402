#!/usr/bin/env -S npx tsx
/**
 * Triage tags for every open PR and issue, plus overlap groups, in one page.
 *
 *   tsx src/triage.ts [--probe] [--offline] [--pr 123,456] [--no-issues]
 *
 * Reads open PRs and issues with `gh` (read-only), fetches PR heads into this
 * tool's clone (refs/x402-pr-checks/pr/N), classifies each item (src/triage/
 * classify.ts, tuned in triage.config.ts), groups overlapping items, and
 * merges in the cached wire / API / signing / inventory results of
 * src/batch.ts when they are for the same head commit. Writes out/triage/
 * triage.json, triage.md, labels.tsv and report.html.
 *
 *   --probe     GET <facilitator>/supported for facilitator listing PRs (cached a day)
 *   --offline   reuse the PR / issue lists from the last run, fetch nothing
 */
import { defaultRepo } from "./lib/default-repo.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { config } from "../pr-checks.config.ts";
import { triageConfig as tc } from "../triage.config.ts";
import { changedFiles, git, run } from "./lib/git.ts";
import type { Report } from "./lib/report.ts";
import { loadFacts } from "./triage/facts.ts";
import { classifyIssue, classifyPr, TAGS, type FileChange, type Triage } from "./triage/classify.ts";
import { overlapGroups, prsReferencing, type ItemRef } from "./triage/overlap.ts";
import { Prober } from "./triage/facilitator-probe.ts";
import { addedDeps, isManifest, type DepChange } from "./triage/deps.ts";
import { renderHtml, type IssueEntry, type PrEntry } from "./html.ts";

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    repo: { type: "string", default: defaultRepo(toolRoot) },
    out: { type: "string", default: path.join(toolRoot, "out", "triage") },
    batch: { type: "string", default: path.join(toolRoot, "out", "open-prs") },
    probe: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    "no-issues": { type: "boolean", default: false },
    pr: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
  process.exit(0);
}
const repo = path.resolve(values.repo!);
const outDir = path.resolve(values.out!);
mkdirSync(outDir, { recursive: true });
const slug = config.batch.repoSlug;
const log = (m: string) => process.stderr.write(m + "\n");

function ghJson<T>(file: string, args: string[]): T {
  const f = path.join(outDir, file);
  if (values.offline && existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  let r = { code: 1, stdout: "", stderr: "" };
  for (let attempt = 1; attempt <= 4; attempt++) {
    r = run("gh", args);
    if (r.code === 0) break;
    log(`  gh ${args[0]} failed (attempt ${attempt}): ${r.stderr.trim().split("\n")[0]}`);
    if (attempt < 4) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000 * attempt);
  }
  if (r.code !== 0) {
    if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
    throw new Error(`gh ${args.join(" ")} failed: ${r.stderr}`);
  }
  writeFileSync(f, r.stdout);
  return JSON.parse(r.stdout);
}

interface GhPr {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  url: string;
  additions: number;
  deletions: number;
  files: { path: string; additions: number; deletions: number }[];
  labels: { name: string }[];
}
interface GhIssue {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  createdAt: string;
  updatedAt: string;
  url: string;
  labels: { name: string }[];
}

log(`Listing open PRs and issues of ${slug} …`);
let prs = ghJson<GhPr[]>("prs.json", [
  "pr", "list", "-R", slug, "--state", "open", "--limit", "2000",
  "--json", "number,title,body,author,headRefOid,baseRefName,isDraft,createdAt,updatedAt,url,additions,deletions,files,labels",
]);
const issues = values["no-issues"]
  ? []
  : ghJson<GhIssue[]>("issues.json", ["issue", "list", "-R", slug, "--state", "open", "--limit", "2000", "--json", "number,title,body,author,createdAt,updatedAt,url,labels"]);
const contributors = new Set<string>(
  (values.offline && existsSync(path.join(outDir, "contributors.json"))
    ? (JSON.parse(readFileSync(path.join(outDir, "contributors.json"), "utf8")) as string[])
    : (() => {
        const r = run("gh", ["api", "--paginate", `repos/${slug}/contributors?per_page=100`, "--jq", ".[].login"]);
        const list = r.stdout.split("\n").filter(Boolean);
        if (r.code === 0) writeFileSync(path.join(outDir, "contributors.json"), JSON.stringify(list));
        else if (existsSync(path.join(outDir, "contributors.json"))) return JSON.parse(readFileSync(path.join(outDir, "contributors.json"), "utf8"));
        return list;
      })()
  ).map((s: string) => s.toLowerCase()),
);
if (values.pr) {
  const want = new Set(values.pr.split(",").map(Number));
  prs = prs.filter(p => want.has(p.number));
}
log(`${prs.length} PRs, ${issues.length} issues, ${contributors.size} contributors on the default branch`);

// ---------------------------------------------------------------- fetch
if (!values.offline) {
  const bases = [...new Set(prs.map(p => p.baseRefName))];
  git(repo, "fetch", "--quiet", "origin", ...bases.map(b => `+refs/heads/${b}:refs/remotes/origin/${b}`));
  const need = prs.filter(p => run("git", ["-C", repo, "cat-file", "-e", `${p.headRefOid}^{commit}`]).code !== 0);
  log(`Fetching ${need.length} PR heads …`);
  for (let i = 0; i < need.length; i += 40) {
    const chunk = need.slice(i, i + 40);
    const r = run("git", ["-C", repo, "fetch", "--quiet", "origin", ...chunk.map(p => `+refs/pull/${p.number}/head:refs/x402-pr-checks/pr/${p.number}`)]);
    if (r.code !== 0) log(`  fetch warning: ${r.stderr.trim().split("\n").slice(-2).join(" ")}`);
  }
}
const facts = loadFacts(repo, "origin/main");

/** Files whose added / removed lines the rules read. */
const wantLines = (p: string) => p.startsWith("specs/") || p === ".github/CODEOWNERS" || Object.values(tc.listings).includes(p);

function parseDiff(diff: string): Map<string, { added: string[]; removed: string[] }> {
  const m = new Map<string, { added: string[]; removed: string[] }>();
  let cur: { added: string[]; removed: string[] } | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).replace(/^b\//, "");
      cur = { added: [], removed: [] };
      if (p !== "/dev/null") m.set(p, cur);
    } else if (line.startsWith("--- ")) {
      const p = line.slice(4).replace(/^a\//, "");
      cur = { added: [], removed: [] };
      if (p !== "/dev/null") m.set(p, cur); // a deleted file keeps its old path
    } else if (cur && line.startsWith("+")) cur.added.push(line.slice(1));
    else if (cur && line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return m;
}

const showFile = (sha: string, p: string) => {
  const r = run("git", ["-C", repo, "show", `${sha}:${p}`]);
  return r.code === 0 ? r.stdout : undefined;
};

function fileChanges(p: GhPr): { files: FileChange[]; exact: boolean; deps: DepChange[] } {
  const have = run("git", ["-C", repo, "cat-file", "-e", `${p.headRefOid}^{commit}`]).code === 0;
  if (!have) {
    // Fallback: gh's file list (at most 100), "added" when the path is not on main.
    return {
      exact: false,
      deps: [],
      files: p.files.map(f => ({ path: f.path, status: facts.files.has(f.path) ? "M" : "A", added: [], removed: [] })),
    };
  }
  const mb = git(repo, "merge-base", `origin/${p.baseRefName}`, p.headRefOid).trim();
  const changed = changedFiles(repo, mb, p.headRefOid);
  const paths = changed.filter(f => wantLines(f.path) || (f.oldPath && wantLines(f.oldPath))).map(f => f.path);
  const lines = paths.length ? parseDiff(git(repo, "diff", "--unified=0", "--no-color", mb, p.headRefOid, "--", ...paths)) : new Map();
  const deps = changed
    .filter(f => isManifest(f.path) && f.status !== "D")
    .map(f => addedDeps(f.path, showFile(mb, f.oldPath ?? f.path), showFile(p.headRefOid, f.path)))
    .filter((d): d is DepChange => !!d);
  return {
    exact: true,
    deps,
    files: changed.map(f => ({ path: f.path, status: f.status, ...(lines.get(f.path) ?? { added: [], removed: [] }) })),
  };
}

// ---------------------------------------------------------------- classify
const prober = values.probe ? new Prober(path.join(outDir, "probe-cache.json")) : undefined;
const now = new Date();
const prTriage = new Map<number, Triage>();
for (const p of prs) {
  const { files, exact, deps } = fileChanges(p);
  const t = classifyPr({ number: p.number, title: p.title, body: p.body ?? "", author: p.author?.login ?? "?", updatedAt: p.updatedAt, files, deps }, facts, contributors, now);
  if (!exact) t.findings.push({ severity: "info", code: "head-not-fetched", location: `#${p.number}`, message: "PR head not fetched: classified from gh's file list (no line-level rules)" });
  if (prober && t.tags.includes("listing-facilitator")) {
    const listing = files.find(f => f.path === tc.listings.facilitator);
    const res = await prober.probe((listing?.added.join("\n") ?? "") + "\n" + (p.body ?? ""));
    if (res.hit) {
      const h = res.hit;
      t.findings.push({
        severity: "info",
        code: "supported-ok",
        location: h.url,
        message: `/supported answers: ${h.kinds} kinds, schemes ${h.schemes!.join(", ") || "?"}, x402 v${h.versions!.join("/v") || "?"}, ${h.networks!.length} networks (${h.networks!.slice(0, 6).join(", ")}${h.networks!.length > 6 ? ", …" : ""}), ${h.signers!.length} signers${h.signers!.length ? ` (${h.signers!.slice(0, 3).join(", ")}${h.signers!.length > 3 ? ", …" : ""})` : ""}`,
      });
      if (!h.signers!.length) t.findings.push({ severity: "review", code: "no-signers", location: h.url, message: "/supported lists no signers, so onchain activity cannot be checked" });
    } else {
      t.findings.push({
        severity: "review",
        code: "supported-unreachable",
        location: res.tried[0]?.url ?? "(no URL found)",
        message: res.tried.length ? `no working /supported among ${res.tried.length} tried URLs (${res.tried.map(r => `${r.url}: ${r.error ?? r.status}`).slice(0, 3).join("; ")}); may need an API key or block by IP` : "no facilitator URL found in the row or PR body",
      });
    }
  }
  prTriage.set(p.number, t);
}
prober?.save();

// vocabulary for issues: every scheme and network known on main or added by an open PR
const vocab = { schemes: new Set(facts.schemes), networks: new Set([...facts.networks, ...tc.networkWords]) };
for (const t of prTriage.values()) for (const k of t.keys) {
  const m = k.match(/^binding:([^/]+)\/(.+)$/);
  if (m) {
    vocab.schemes.add(m[1]);
    vocab.networks.add(m[2]);
  }
  const s = k.match(/^scheme:(.+)$/);
  if (s) vocab.schemes.add(s[1]);
}
const issueTriage = new Map<number, Triage>();
for (const i of issues) {
  issueTriage.set(i.number, classifyIssue({ number: i.number, title: i.title, body: i.body ?? "", author: i.author?.login ?? "?", updatedAt: i.updatedAt, labels: i.labels.map(l => l.name) }, facts, vocab, now));
}

// ---------------------------------------------------------------- overlap
const refs: ItemRef[] = [
  ...prs.map(p => ({ kind: "pr" as const, number: p.number, title: p.title, keys: prTriage.get(p.number)!.keys, refs: prTriage.get(p.number)!.refs })),
  ...issues.map(i => ({ kind: "issue" as const, number: i.number, title: i.title, keys: issueTriage.get(i.number)!.keys, refs: issueTriage.get(i.number)!.refs })),
];
const groups = overlapGroups(refs);
const inGroup = new Set<string>();
for (const g of groups) if (g.kind !== "similar-title" && g.kind !== "extension-touch") for (const it of g.items) inGroup.add(`${it.kind}:${it.number}`);
for (const [n, t] of prTriage) if (inGroup.has(`pr:${n}`)) t.tags = [...new Set([...t.tags, "overlap"])].sort();
const referenced = prsReferencing(refs);
const closedBy = new Map<number, number[]>();
for (const [n, t] of prTriage) for (const c of t.closes ?? []) closedBy.set(c, [...(closedBy.get(c) ?? []), n]);
const issueNums = new Set(issues.map(i => i.number));
for (const [n, t] of issueTriage) {
  if (inGroup.has(`issue:${n}`)) t.tags = [...new Set([...t.tags, "overlap"])].sort();
  const fix = closedBy.get(n) ?? [];
  const by = (referenced.get(n) ?? []).filter(x => !fix.includes(x));
  if (fix.length) {
    t.tags = [...new Set([...t.tags, "has-open-pr"])].sort();
    t.findings.push({ severity: fix.length > 1 ? "review" : "info", code: fix.length > 1 ? "several-fix-prs" : "fixed-by", location: fix.map(x => `#${x}`).join(" "), message: `open PR${fix.length > 1 ? "s" : ""} ${fix.map(x => `#${x}`).join(", ")} say${fix.length > 1 ? "" : "s"} it closes this issue` });
  }
  if (by.length) t.findings.push({ severity: "info", code: "mentioned-by", location: by.map(x => `#${x}`).join(" "), message: `mentioned by open PR${by.length > 1 ? "s" : ""} ${by.map(x => `#${x}`).join(", ")}` });
}
// PRs that close the same issue compete with each other.
for (const [issue, ps] of closedBy) if (ps.length > 1 && issueNums.has(issue)) groups.unshift({ key: `fixes:${issue}`, kind: "same-issue", label: `PRs that each close issue #${issue}`, items: [...ps.map(n => ({ kind: "pr" as const, number: n })), { kind: "issue" as const, number: issue }] });
for (const g of groups) if (g.kind === "same-issue") for (const it of g.items) if (it.kind === "pr") { const t = prTriage.get(it.number)!; t.tags = [...new Set([...t.tags, "overlap"])].sort(); }

// ---------------------------------------------------------------- merge batch results, write
const entries: PrEntry[] = prs
  .sort((a, b) => b.number - a.number)
  .map(p => {
    const f = path.join(path.resolve(values.batch!), "prs", String(p.number), "report.json");
    let report: Report | undefined = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined;
    if (report && report.headSha !== p.headRefOid) report = undefined; // stale: the PR moved since the batch run
    return {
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
      report,
      triage: prTriage.get(p.number),
    };
  });
const issueEntries: IssueEntry[] = issues
  .sort((a, b) => b.number - a.number)
  .map(i => ({ number: i.number, title: i.title, author: i.author?.login ?? "?", url: i.url, updatedAt: i.updatedAt, ghLabels: i.labels.map(l => l.name), triage: issueTriage.get(i.number)! }));

writeFileSync(path.join(outDir, "triage.json"), JSON.stringify({ generatedAt: now.toISOString(), base: facts.sha, prs: entries.map(e => ({ number: e.number, labels: [...new Set([...(e.report?.labels ?? []), ...e.triage!.tags])].sort(), ...e.triage })), issues: issueEntries.map(e => ({ number: e.number, ...e.triage })), groups }, null, 1));
writeFileSync(
  path.join(outDir, "labels.tsv"),
  [...entries.map(e => `pr\t${e.number}\t${[...new Set([...(e.report?.labels ?? []), ...e.triage!.tags])].sort().join(",")}`), ...issueEntries.map(e => `issue\t${e.number}\t${e.triage.tags.join(",")}`)].join("\n") + "\n",
);
writeFileSync(path.join(outDir, "triage.md"), toMarkdown());
writeFileSync(
  path.join(outDir, "report.html"),
  renderHtml({
    generatedAt: now.toISOString(),
    repoSlug: slug,
    totalOpen: prs.length,
    relevant: prs.length,
    checks: `triage${entries.some(e => e.report) ? " + " + (entries.find(e => e.report)?.report?.results.map(r => r.id).join(",") ?? "") : ""}`,
    prs: entries,
    issues: issueEntries,
    groups,
    tagInfo: TAGS,
  }),
);
log(`Report: ${path.join(outDir, "report.html")}`);

function toMarkdown(): string {
  const count = (list: { triage?: Triage }[], tag: string) => list.filter(e => e.triage?.tags.includes(tag)).length;
  const out = [`# x402 triage (${now.toISOString().slice(0, 10)})`, "", `${prs.length} open PRs, ${issues.length} open issues, base \`${facts.sha.slice(0, 9)}\`.`, "", "| Tag | PRs | Issues | Meaning |", "|---|---|---|---|"];
  for (const [t, d] of Object.entries(TAGS)) {
    const a = count(entries, t), b = count(issueEntries, t);
    if (a || b) out.push(`| \`${t}\` | ${a} | ${b} | ${d} |`);
  }
  out.push("", "## Overlap groups", "");
  const link = (it: { kind: string; number: number }) => `[#${it.number}](https://github.com/${slug}/${it.kind === "pr" ? "pull" : "issues"}/${it.number})${it.kind === "issue" ? " (issue)" : ""}`;
  for (const g of groups) out.push(`- **${g.label}**: ${g.items.map(link).join(", ")}${g.note ? ` _(shared: ${g.note})_` : ""}`);
  out.push("");
  return out.join("\n");
}
