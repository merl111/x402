#!/usr/bin/env -S npx tsx
/**
 * Set a PR's labels and sticky comments on GitHub. Meant for the trusted
 * label workflow: it never runs PR code, and treats
 * the analyze job's artifact as untrusted.
 *
 *   tsx src/ci/label.ts --stage paths  --pr N [--dry-run]
 *       area labels from the PR's changed files (synced), and the
 *       commit-signing check: `unverified` label plus a sticky comment while
 *       any commit is unverified (removed again once all are verified); exits 1 then.
 *       Also the checks that only read git (touches-signing, new-scheme,
 *       new-mechanism), and `needs-rebase` plus a comment to the author while the PR has
 *       merge conflicts (removed again, with the comment, once it merges).
 *   tsx src/ci/label.ts --stage rebase [--all-prs] [--dry-run]
 *       the same merge-conflict check for open PRs (after a push to the base
 *       branch, a PR can start to conflict without any event of its own). Only
 *       PRs opened since this tool reached the base branch; with
 *       --all-prs older ones get the label too, but never a comment.
 *   tsx src/ci/label.ts --stage checks --artifact DIR --head-sha SHA [--dry-run]
 *       check labels from the analyze job's labels.txt (only names in
 *       config.labels.checks) and the sticky report comment. The PR number in
 *       the artifact must have SHA as its head.
 *   tsx src/ci/label.ts --stage no-report --head-sha SHA --head-owner O --head-branch B --run-url URL [--dry-run]
 *       the analyze run ended without a report: say so in the report comment.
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
  networksAt,
  pathLabels,
  pathRules,
  checkStagePlan,
  needsRebaseComment,
  noReportComment,
  rebaseAction,
  syncPlan,
  TRUSTED_CHECK_LABELS,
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
    "head-owner": { type: "string" },
    "head-branch": { type: "string" },
    "run-url": { type: "string" },
    "all-prs": { type: "boolean", default: false },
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

/** Delete the bot comment that contains `marker`, if there is one. */
function removeSticky(pr: number, marker: string) {
  const c = ghList(`repos/${slug}/issues/${pr}/comments?per_page=100`).find(x => x.user?.type === "Bot" && typeof x.body === "string" && x.body.includes(marker));
  if (c) write(`#${pr}: delete comment ${c.id} (${marker})`, ["api", "-X", "DELETE", `repos/${slug}/issues/comments/${c.id}`]);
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
  // Run here for every PR, not only in the checks stage: that one depends on
  // the analyze run, which a PR can make fail (it runs the PR's own workflow
  // file) and which GitHub does not start at all while the PR conflicts.
  const trusted = info.head?.sha ? trustedCheckLabels(pr, info.head.sha) : undefined;
  if (trusted) {
    applySync(pr, syncPlan(currentLabels(pr), checkLabels(trusted, cfg), checkLabels(TRUSTED_CHECK_LABELS, cfg)));
  } else {
    console.error(`#${pr}: the signing and inventory checks did not run, their labels are unchanged`);
  }

  if (!unverified.length) {
    removeSticky(pr, u.marker);
    console.log(`#${pr}: all ${commits.length} commits are verified`);
    return trusted ? 0 : 1;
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
  const lines = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8").split("\n").map(x => x.trim()) : []);
  // Signing and inventory only read git, so they are re-run here on the PR's
  // commits (fetched as data, never checked out or executed) and what the
  // artifact says about them is ignored. Wire and API labels must come from
  // the analyze job, which ran PR code.
  applySync(pr, checkStagePlan(currentLabels(pr), { labels: lines("labels.txt"), undecided: lines("undecided.txt") }, trustedCheckLabels(pr, head), cfg));

  const md = existsSync(path.join(dir, "report.md")) ? readFileSync(path.join(dir, "report.md"), "utf8").slice(0, MAX_COMMENT) : "";
  if (!md.startsWith(REPORT_MARKER)) {
    console.log(`#${pr}: report without marker, not posting`);
    return 1;
  }
  // Written by PR code: no @mentions (they would notify people as the bot).
  stickyComment(pr, REPORT_MARKER, md.replace(/@(?=[A-Za-z0-9_-])/g, "@\u200b"));
  return 0;
}

/** The analyze run gave no artifact: replace the report comment, which is about an older commit. */
function stageNoReport(): number {
  const sha = values["head-sha"] ?? "";
  const owner = values["head-owner"];
  const branch = values["head-branch"];
  if (!/^[0-9a-f]{40}$/.test(sha) || !owner || !branch) throw new Error("--stage no-report needs --head-sha, --head-owner and --head-branch");
  // The run names no PR when it comes from a fork, so find it by its head.
  const prs = ghList(`repos/${slug}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`).filter(p => p.head?.sha === sha);
  if (!prs.length) console.log(`no open PR has ${sha} as its head: pushed since, or closed`);
  for (const p of prs) {
    // The analyze job does nothing while the PR's base has no checker.
    if (run("git", ["-C", values.repo!, "cat-file", "-e", `${p.base?.sha}:scripts/pr-checks/package.json`]).code !== 0) {
      console.log(`#${p.number}: no checker on its base commit, no report expected`);
      continue;
    }
    stickyComment(p.number, REPORT_MARKER, noReportComment(REPORT_MARKER, sha, values["run-url"] ?? ""));
  }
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
function syncRebase(pr: number, author: string | undefined, base: string, ok: boolean | undefined, labels?: string[], comment = true) {
  const r = cfg.needsRebase;
  if (ok === undefined) {
    console.log(`#${pr}: mergeability unknown, ${r.label} unchanged`);
    return;
  }
  const has = (labels ?? currentLabels(pr)).includes(r.label);
  if (!ok) {
    // Comment first: the sweep skips PRs that have the label, so a comment
    // that failed after the label was set would never be retried.
    if (comment) stickyComment(pr, r.marker, needsRebaseComment(cfg, author, base));
    if (!has) {
      ensureLabel(r.label, r.color, r.description);
      write(`#${pr}: add label ${r.label}`, ["api", "-X", "POST", `repos/${slug}/issues/${pr}/labels`, "-f", `labels[]=${r.label}`]);
    }
    return;
  }
  if (has) {
    write(`#${pr}: remove label ${r.label}`, ["api", "-X", "DELETE", `repos/${slug}/issues/${pr}/labels/${encodeURIComponent(r.label)}`]);
    removeSticky(pr, r.marker);
  }
}

/**
 * When this tool reached the base branch (ms), from the checkout's
 * history. Unknown (a shallow clone): infinity, so no PR counts as new.
 */
function toolSince(): number {
  const r = run("git", ["-C", values.repo!, "log", "--first-parent", "--diff-filter=A", "--format=%cI", "HEAD", "--", cfg.sinceFile]);
  const t = Date.parse(r.stdout.trim().split("\n").pop() ?? "");
  return Number.isNaN(t) ? Infinity : t;
}

/** Open PRs: merge-conflict label and comment (src/lib/labels.ts, rebaseAction). */
function stageRebase(): number {
  const [owner, name] = slug.split("/");
  const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{number createdAt mergeable baseRefName author{login} labels(first:100){nodes{name}}}}}}`;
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
  const since = toolSince();
  const all = values["all-prs"]!;
  console.log(`PRs opened before ${Number.isFinite(since) ? new Date(since).toISOString() : "now"}: ${all ? "label only, no comment" : "left alone"}`);
  let failed = 0;
  for (const p of prs) {
    const labels = p.labels.nodes.map((l: any) => l.name);
    const action = rebaseAction({ createdAt: p.createdAt, mergeable: p.mergeable, labels }, cfg.needsRebase.label, since, all);
    if (action === "none") continue;
    try {
      syncRebase(p.number, p.author?.login, p.baseRefName, action === "clear", labels, action === "set");
    } catch (e) {
      // One PR must not stop the others; the next push to main tries it again.
      failed++;
      console.error(`#${p.number}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const count = (m: string) => prs.filter(p => p.mergeable === m).length;
  console.log(`${prs.length} open PRs, ${count("CONFLICTING")} with merge conflicts, ${count("UNKNOWN")} unknown, ${failed} failed`);
  return failed ? 1 : 0;
}

/** Run signing + inventory on the PR's head commit in the trusted checkout; undefined if that is not possible. */
function trustedCheckLabels(pr: number, head: string): string[] | undefined {
  const repo = values.repo!;
  const baseRef = ghJson(["api", `repos/${slug}/pulls/${pr}`]).base?.ref;
  if (!baseRef || !/^[A-Za-z0-9._/-]+$/.test(baseRef)) return undefined;
  const f = run("git", ["-C", repo, "fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${pr}/head:refs/x402-pr-checks/trusted/${pr}`, `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`]);
  if (f.code !== 0 || run("git", ["-C", repo, "cat-file", "-e", `${head}^{commit}`]).code !== 0) {
    console.log(`#${pr}: could not fetch the PR commits (${f.stderr.trim().slice(0, 200)})`);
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
  if (values.stage === "no-report") process.exit(stageNoReport());
  if (values.stage === "rebase") process.exit(stageRebase());
  console.error("usage: label.ts --stage paths --pr N | --stage rebase [--all-prs] | --stage checks --artifact DIR --head-sha SHA | --stage no-report --head-sha SHA --head-owner O --head-branch B --run-url URL  [--dry-run]");
  process.exit(2);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(3);
}
