#!/usr/bin/env -S npx tsx
/**
 * Set a PR's labels and sticky comments on GitHub. Meant for the trusted
 * workflow (ci/x402-pr-checks-label.yml): it never runs PR code, and treats
 * the analyze job's artifact as untrusted.
 *
 *   tsx src/ci/label.ts --stage paths  --pr N [--dry-run]
 *       area labels from the PR's changed files (replaces actions/labeler,
 *       synced), and the commit-signing check: `unverified` label plus a
 *       sticky comment while any commit is unverified; exits 1 then, like the
 *       old workflow did.
 *       Also `needs-rebase` plus a comment to the author while the PR has
 *       merge conflicts (removed again, with the comment, once it merges).
 *   tsx src/ci/label.ts --stage rebase [--dry-run]
 *       the same merge-conflict check for every open PR (after a push to the
 *       base branch, a PR can start to conflict without any event of its own).
 *   tsx src/ci/label.ts --stage checks --artifact DIR --head-sha SHA [--dry-run]
 *       check labels from the analyze job's labels.txt (only names in
 *       config.labels.checks) and the sticky report comment. The PR number in
 *       the artifact must have SHA as its head.
 *
 * Uses `gh` (GH_TOKEN, GH_REPO). --dry-run only reads from GitHub and prints
 * what it would change. --repo is the x402 checkout of the base branch, used
 * to list the networks.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { config } from "../../pr-checks.config.ts";
import { defaultRepo } from "../lib/default-repo.ts";
import { run } from "../lib/git.ts";
import {
  checkLabels,
  managedCheckLabels,
  networksAt,
  pathLabels,
  pathRules,
  needsRebaseComment,
  syncPlan,
  unverifiedComment,
  type CommitInfo,
} from "../lib/labels.ts";

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values } = parseArgs({
  options: {
    stage: { type: "string" },
    pr: { type: "string" },
    artifact: { type: "string" },
    "head-sha": { type: "string" },
    repo: { type: "string", default: defaultRepo(toolRoot) },
    "base-ref": { type: "string", default: "HEAD" },
    "repo-slug": { type: "string", default: process.env.GH_REPO ?? config.batch.repoSlug },
    "dry-run": { type: "boolean", default: false },
  },
});

const cfg = config.labels;
const slug = values["repo-slug"]!;
const dry = values["dry-run"]!;
const REPORT_MARKER = "<!-- x402-pr-checks -->";
const MAX_COMMENT = 60000;

function gh(args: string[], input?: string): string {
  const r = run("gh", args, input === undefined ? {} : { input });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout;
}
const ghJson = (args: string[]) => JSON.parse(gh(args));
/** Paginated list endpoints: gh --paginate --slurp gives an array of pages. */
const ghList = (endpoint: string): any[] => (ghJson(["api", "--paginate", "--slurp", endpoint]) as any[][]).flat();

/** A write call, or its description in --dry-run. */
function write(desc: string, args: string[], input?: string) {
  if (dry) {
    console.log(`[dry-run] ${desc}`);
    return;
  }
  gh(args, input);
  console.log(desc);
}

function currentLabels(pr: number): string[] {
  return ghList(`repos/${slug}/issues/${pr}/labels?per_page=100`).map(l => l.name);
}

function ensureLabel(name: string, color = cfg.style[name]?.color ?? cfg.defaultColor, description = cfg.style[name]?.description) {
  if (run("gh", ["api", `repos/${slug}/labels/${encodeURIComponent(name)}`]).code === 0) return;
  write(`create label ${name}`, ["api", "-X", "POST", `repos/${slug}/labels`, "-f", `name=${name}`, ...(color ? ["-f", `color=${color}`] : []), ...(description ? ["-f", `description=${description}`] : [])]);
}

function applySync(pr: number, plan: { add: string[]; remove: string[] }) {
  for (const l of plan.add) {
    ensureLabel(l);
    write(`#${pr}: add label ${l}`, ["api", "-X", "POST", `repos/${slug}/issues/${pr}/labels`, "-f", `labels[]=${l}`]);
  }
  for (const l of plan.remove) {
    write(`#${pr}: remove label ${l}`, ["api", "-X", "DELETE", `repos/${slug}/issues/${pr}/labels/${encodeURIComponent(l)}`]);
  }
  if (!plan.add.length && !plan.remove.length) console.log(`#${pr}: labels already in sync`);
}

/** Create or update the bot comment that contains `marker`. */
function stickyComment(pr: number, marker: string, body: string) {
  const existing = ghList(`repos/${slug}/issues/${pr}/comments?per_page=100`).find(
    c => c.user?.type === "Bot" && typeof c.body === "string" && c.body.includes(marker),
  );
  const payload = JSON.stringify({ body });
  if (existing) write(`#${pr}: update comment ${existing.id} (${marker})`, ["api", "-X", "PATCH", `repos/${slug}/issues/comments/${existing.id}`, "--input", "-"], payload);
  else write(`#${pr}: add comment (${marker})`, ["api", "-X", "POST", `repos/${slug}/issues/${pr}/comments`, "--input", "-"], payload);
}

function prNumber(raw: string | undefined): number {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error(`not a PR number: ${JSON.stringify(raw)}`);
  return n;
}

// ------------------------------------------------------------------ stages

function stagePaths(): number {
  const pr = prNumber(values.pr);
  const info = ghJson(["api", `repos/${slug}/pulls/${pr}`]);
  // File list from GitHub, not from PR code. GitHub caps it at 3000 files.
  const files = ghList(`repos/${slug}/pulls/${pr}/files?per_page=100`).flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
  const base = run("git", ["-C", values.repo!, "rev-parse", values["base-ref"]!]);
  const networks = base.code === 0 ? networksAt(values.repo!, base.stdout.trim(), cfg) : [];
  const rules = pathRules(cfg, networks);
  const want = pathLabels(files, rules);
  console.log(`#${pr}: ${files.length} files, ${networks.length} networks, area labels: ${want.join(", ") || "none"}`);

  const commits: CommitInfo[] = ghList(`repos/${slug}/pulls/${pr}/commits?per_page=100`).map(c => ({
    sha: c.sha,
    verified: !!c.commit?.verification?.verified,
    reason: c.commit?.verification?.reason,
  }));
  const unverified = commits.filter(c => !c.verified);
  const u = cfg.unverified;
  const current = currentLabels(pr);
  const managed = [...Object.keys(rules), u.label];
  if (unverified.length) {
    want.push(u.label);
    if (!current.includes(u.label)) ensureLabel(u.label, u.color, u.description);
  }
  applySync(pr, syncPlan(current, want, managed));
  const ok = mergeable(pr, info);
  syncRebase(pr, info.user?.login, info.base?.ref ?? "main", ok);
  // A conflicting PR gets no analyze run (GitHub runs no pull_request
  // workflow without a test merge), so the checks stage never comes. The
  // checks that only read git run here instead: touches-signing, new-scheme,
  // new-mechanism. Wire and API labels wait for the rebase.
  if (ok === false && info.head?.sha) {
    const trusted = trustedCheckLabels(pr, info.head.sha);
    if (trusted) {
      const mine = TRUSTED_CHECK_LABELS.map(n => cfg.checks[n]).filter(Boolean);
      applySync(pr, syncPlan(currentLabels(pr), checkLabels(trusted, cfg), mine));
    }
  }

  if (!unverified.length) {
    console.log(`#${pr}: all ${commits.length} commits are verified`);
    return 0;
  }
  stickyComment(pr, u.marker, unverifiedComment(cfg, info.user?.login ?? "contributor", commits));
  console.log(`#${pr}: ${unverified.length} of ${commits.length} commits unverified`);
  return 1;
}

function stageChecks(): number {
  const dir = values.artifact;
  if (!dir || !existsSync(path.join(dir, "pr-number.txt"))) {
    console.log("no artifact: nothing to label");
    return 0;
  }
  const pr = prNumber(readFileSync(path.join(dir, "pr-number.txt"), "utf8").slice(0, 12));
  const runHead = values["head-sha"] ?? "";
  // The artifact was written by a job that ran PR code: it must name the PR
  // whose head commit that run checked.
  const head = ghJson(["api", `repos/${slug}/pulls/${pr}`]).head?.sha;
  if (!/^[0-9a-f]{40}$/.test(runHead) || head !== runHead) {
    console.log(`#${pr}: head is ${head}, the run checked ${runHead || "?"}: pushed since, or not this PR. Skipping.`);
    return 0;
  }
  const untrusted = existsSync(path.join(dir, "labels.txt")) ? readFileSync(path.join(dir, "labels.txt"), "utf8").split("\n").map(s => s.trim()) : [];
  // Signing and inventory only read git, so they are re-run here on the PR's
  // commits (fetched as data, never checked out or executed). A PR cannot
  // forge those labels away; wire and API labels must come from the analyze
  // job, which ran PR code.
  const trusted = trustedCheckLabels(pr, head);
  const names = trusted ? [...untrusted.filter(n => !TRUSTED_CHECK_LABELS.includes(n)), ...trusted] : untrusted;
  const want = checkLabels(names, cfg);
  applySync(pr, syncPlan(currentLabels(pr), want, managedCheckLabels(cfg)));

  const md = existsSync(path.join(dir, "report.md")) ? readFileSync(path.join(dir, "report.md"), "utf8").slice(0, MAX_COMMENT) : "";
  if (!md.startsWith(REPORT_MARKER)) {
    console.log(`#${pr}: report without marker, not posting`);
    return 1;
  }
  // Written by PR code: no @mentions (they would notify people as the bot).
  stickyComment(pr, REPORT_MARKER, md.replace(/@(?=[A-Za-z0-9_-])/g, "@\u200b"));
  return 0;
}

/** Whether a PR merges into its base: true, false, or undefined while GitHub is still computing it. */
function mergeable(pr: number, info?: any): boolean | undefined {
  for (let i = 0; i < 6; i++) {
    const m = (i === 0 && info ? info : ghJson(["api", `repos/${slug}/pulls/${pr}`])).mergeable;
    if (typeof m === "boolean") return m;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); // GitHub computes it in the background
  }
  return undefined;
}

/** Set or clear `needs-rebase` and its comment. Unknown state: leave everything as it is. */
function syncRebase(pr: number, author: string | undefined, base: string, ok: boolean | undefined, labels?: string[]) {
  const r = cfg.needsRebase;
  if (ok === undefined) {
    console.log(`#${pr}: mergeability unknown, ${r.label} unchanged`);
    return;
  }
  const has = (labels ?? currentLabels(pr)).includes(r.label);
  if (!ok) {
    if (!has) {
      ensureLabel(r.label, r.color, r.description);
      write(`#${pr}: add label ${r.label}`, ["api", "-X", "POST", `repos/${slug}/issues/${pr}/labels`, "-f", `labels[]=${r.label}`]);
    }
    stickyComment(pr, r.marker, needsRebaseComment(cfg, author, base));
    return;
  }
  if (has) {
    write(`#${pr}: remove label ${r.label}`, ["api", "-X", "DELETE", `repos/${slug}/issues/${pr}/labels/${encodeURIComponent(r.label)}`]);
    const c = ghList(`repos/${slug}/issues/${pr}/comments?per_page=100`).find(x => x.user?.type === "Bot" && typeof x.body === "string" && x.body.includes(r.marker));
    if (c) write(`#${pr}: delete comment ${c.id} (${r.marker})`, ["api", "-X", "DELETE", `repos/${slug}/issues/comments/${c.id}`]);
  }
}

/** Every open PR: merge-conflict label and comment. */
function stageRebase(): number {
  const [owner, name] = slug.split("/");
  const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{number mergeable baseRefName author{login} labels(first:100){nodes{name}}}}}}`;
  const list = () => {
    const out: any[] = [];
    let after: string | undefined;
    do {
      const r = ghJson(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...(after ? ["-f", `after=${after}`] : [])]);
      const page = r.data.repository.pullRequests;
      out.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
    } while (after);
    return out;
  };
  // The first listing makes GitHub compute mergeability that is still UNKNOWN; ask again after a pause.
  let prs = list();
  if (prs.some(p => p.mergeable === "UNKNOWN")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    prs = list();
  }
  let conflicting = 0;
  for (const p of prs) {
    const ok = p.mergeable === "MERGEABLE" ? true : p.mergeable === "CONFLICTING" ? false : undefined;
    const labels = p.labels.nodes.map((l: any) => l.name);
    if (ok === false) conflicting++;
    // Only touch PRs whose state changed: a conflicting PR that has the label keeps its comment.
    if ((ok === false && labels.includes(cfg.needsRebase.label)) || (ok === true && !labels.includes(cfg.needsRebase.label)) || ok === undefined) continue;
    syncRebase(p.number, p.author?.login, p.baseRefName, ok, labels);
  }
  console.log(`${prs.length} open PRs, ${conflicting} with merge conflicts, ${prs.filter(p => p.mergeable === "UNKNOWN").length} unknown`);
  return 0;
}

/** Labels of the checks that never run PR code. */
const TRUSTED_CHECK_LABELS = ["touches-signing", "new-scheme", "new-mechanism"];

/** Run signing + inventory on the PR's head commit in the trusted checkout; undefined if that is not possible. */
function trustedCheckLabels(pr: number, head: string): string[] | undefined {
  const repo = values.repo!;
  const baseRef = ghJson(["api", `repos/${slug}/pulls/${pr}`]).base?.ref;
  if (!baseRef || !/^[A-Za-z0-9._/-]+$/.test(baseRef)) return undefined;
  const f = run("git", ["-C", repo, "fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${pr}/head:refs/x402-pr-checks/trusted/${pr}`, `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`]);
  if (f.code !== 0 || run("git", ["-C", repo, "cat-file", "-e", `${head}^{commit}`]).code !== 0) {
    console.log(`#${pr}: could not fetch the PR commits (${f.stderr.trim().slice(0, 200)}); using the analyze job's labels`);
    return undefined;
  }
  const out = path.join(toolRoot, ".work", "trusted-checks");
  const r = run(path.join(toolRoot, "node_modules", ".bin", "tsx"), [path.join(toolRoot, "src", "cli.ts"), "--repo", repo, "--base", `origin/${baseRef}`, "--head", head, "--checks", "signing,inventory", "--out", out, "--quiet"], { cwd: toolRoot });
  if (r.code !== 0 || !existsSync(path.join(out, "labels.txt"))) return undefined;
  const labels = readFileSync(path.join(out, "labels.txt"), "utf8").split("\n").map(x => x.trim()).filter(Boolean);
  console.log(`#${pr}: trusted signing/inventory labels: ${labels.join(", ") || "none"}`);
  return labels;
}

try {
  if (values.stage === "paths") process.exit(stagePaths());
  if (values.stage === "checks") process.exit(stageChecks());
  if (values.stage === "rebase") process.exit(stageRebase());
  console.error("usage: label.ts --stage paths --pr N | --stage rebase | --stage checks --artifact DIR --head-sha SHA  [--dry-run]");
  process.exit(2);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(3);
}
