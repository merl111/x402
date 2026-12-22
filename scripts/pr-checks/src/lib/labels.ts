/**
 * PR labels: area labels from changed paths (what actions/labeler did), check
 * labels from the report, and the commit-signing label. Pure functions; the
 * GitHub calls live in src/ci/label.ts.
 */
import picomatch from "picomatch";
import type { Config } from "../../pr-checks.config.ts";
import { run } from "./git.ts";

type LabelConfig = Config["labels"];

/** Networks known on a commit: the repo's networks file plus every mechanism directory. */
export function networksAt(repo: string, sha: string, cfg: LabelConfig): string[] {
  const out = new Set<string>();
  const f = run("git", ["-C", repo, "show", `${sha}:${cfg.networksFile}`]);
  if (f.code === 0) {
    try {
      for (const n of JSON.parse(f.stdout).networks ?? []) if (typeof n === "string") out.add(n);
    } catch {}
  }
  for (const d of cfg.networkDirs) {
    const r = run("git", ["-C", repo, "ls-tree", "-d", "--name-only", `${sha}:${d}`]);
    if (r.code === 0) for (const n of r.stdout.split("\n").map(s => s.trim()).filter(Boolean)) out.add(n);
  }
  // A label name must be a plain identifier.
  return [...out].filter(n => /^[a-z0-9][a-z0-9-]*$/.test(n)).sort();
}

/** Every area label rule, networks included: label -> globs. */
export function pathRules(cfg: LabelConfig, networks: string[]): Record<string, string[]> {
  const rules: Record<string, string[]> = { ...cfg.paths };
  for (const n of networks) rules[n] = [...(rules[n] ?? []), ...cfg.networkPaths.map(p => p.replaceAll("{n}", n))];
  return rules;
}

/** Area labels for a set of changed paths (any glob matches any file, like actions/labeler). */
export function pathLabels(paths: string[], rules: Record<string, string[]>): string[] {
  const out: string[] = [];
  for (const [label, globs] of Object.entries(rules)) {
    const m = picomatch(globs, { dot: true });
    if (paths.some(p => m(p))) out.push(label);
  }
  return out.sort();
}

/** Check labels (as the checks name them) mapped to PR labels; unknown names are dropped. */
export function checkLabels(names: string[], cfg: LabelConfig): string[] {
  return [...new Set(names.map(n => cfg.checks[n]).filter(Boolean))].sort();
}

/** All PR labels the check stage owns. */
export const managedCheckLabels = (cfg: LabelConfig) => [...new Set(Object.values(cfg.checks))].sort();

/** Checks that only read git: the label workflow runs them itself, so a PR cannot influence them. */
export const TRUSTED_CHECK_LABELS = ["touches-signing", "new-scheme", "new-mechanism"];

/**
 * What the check stage sets, from the analyze job's artifact (untrusted) and
 * the label workflow's own run of the trusted checks (undefined if that failed).
 * A label whose state is unknown is not managed, so it stays as it is.
 */
export function checkStagePlan(current: string[], artifact: { labels: string[]; undecided: string[] }, trusted: string[] | undefined, cfg: LabelConfig): { add: string[]; remove: string[] } {
  const names = [...artifact.labels.filter(n => !TRUSTED_CHECK_LABELS.includes(n)), ...(trusted ?? [])];
  const unknown = new Set(checkLabels([...artifact.undecided.filter(n => !TRUSTED_CHECK_LABELS.includes(n)), ...(trusted ? [] : TRUSTED_CHECK_LABELS)], cfg));
  return syncPlan(current, checkLabels(names, cfg), managedCheckLabels(cfg).filter(l => !unknown.has(l)));
}

export interface RebasePr {
  createdAt: string;
  mergeable: string;
  labels: string[];
}

/**
 * What the sweep over all open PRs does with one of them. PRs opened before
 * `since` (when the workflow reached the base branch) are left alone, or with
 * `all` get the label but never a comment.
 */
export function rebaseAction(p: RebasePr, label: string, since: number, all: boolean): "set" | "label-only" | "clear" | "none" {
  const isNew = Date.parse(p.createdAt) >= since;
  if (!isNew && !all) return "none";
  const has = p.labels.includes(label);
  if (p.mergeable === "CONFLICTING" && !has) return isNew ? "set" : "label-only";
  if (p.mergeable === "MERGEABLE" && has) return "clear";
  return "none";
}

/** Labels to add and remove so that, within `managed`, exactly `want` is set. */
export function syncPlan(current: string[], want: string[], managed: string[]): { add: string[]; remove: string[] } {
  const cur = new Set(current);
  return {
    add: want.filter(l => !cur.has(l)),
    remove: managed.filter(l => cur.has(l) && !want.includes(l)),
  };
}

export interface CommitInfo {
  sha: string;
  verified: boolean;
  reason?: string;
}

/** The sticky comment for unverified commits. */
export function unverifiedComment(cfg: LabelConfig, author: string, commits: CommitInfo[]): string {
  return [
    cfg.unverified.marker,
    `Thanks for your contribution @${author}!`,
    "Note that we require commit signing, please rebase and verify your commits.",
    "",
    `See here for instructions: ${cfg.unverified.docsUrl}`,
    "",
    "The team will not review this PR before ALL commits have been verified and it will be closed after 1 week of inactivity.",
    "",
    "Unverified commits:",
    ...commits.filter(c => !c.verified).map(c => `- \`${c.sha.slice(0, 7)}\`: ${c.reason || "unverified"}`),
  ].join("\n");
}

/** Why a label is set: a changed file (area / network labels) or a finding (check labels). */
export interface LabelReason {
  file?: string;
  line?: number;
  side?: "base" | "head";
  check?: string;
  code?: string;
  text: string;
}

/** Which findings set each check label (names as the checks use them, before `cfg.checks`). */
const CHECK_LABEL_FINDINGS: Record<string, (f: { check?: string; severity: string; code: string }) => boolean> = {
  "wire-breaking": f => f.check === "wire" && f.severity === "breaking",
  "api-breaking": f => !!f.check?.startsWith("api") && f.severity === "breaking",
  "spec-drift": f => f.check === "wire" && f.code === "wire-change-without-spec",
  "touches-signing": f => f.check === "signing" && f.severity !== "info",
  "new-scheme": f => f.check === "inventory" && f.code === "new-scheme",
  "new-mechanism": f => f.check === "inventory" && ["new-chain-family", "new-scheme-network-spec", "new-implementation"].includes(f.code),
};

type ReportLike = { results: { id: string; labels: string[]; findings: { severity: string; code: string; location: string; message: string; file?: string; line?: number; side?: "base" | "head"; check?: string }[] }[] };

/** For every PR label, what caused it: matching files for path labels, findings for check labels. */
export function labelReasons(paths: string[], rules: Record<string, string[]>, report: ReportLike | undefined, cfg: LabelConfig): Record<string, LabelReason[]> {
  const out: Record<string, LabelReason[]> = {};
  for (const [label, globs] of Object.entries(rules)) {
    const m = picomatch(globs, { dot: true });
    const hits = paths.filter(p => m(p));
    if (hits.length) out[label] = hits.map(file => ({ file, text: "changed file" }));
  }
  for (const r of report?.results ?? []) {
    for (const name of r.labels) {
      const label = cfg.checks[name];
      const pick = CHECK_LABEL_FINDINGS[name];
      if (!label) continue;
      const hits = r.findings.map(f => ({ ...f, check: f.check ?? r.id })).filter(f => (pick ? pick(f) : f.severity !== "info"));
      (out[label] ??= []).push(...hits.map(f => ({ file: f.file, line: f.line, side: f.side, check: f.check, code: f.code, text: `${f.location}: ${f.message}` })));
    }
  }
  return out;
}

/** Replaces the report while the analyze run for the PR's head commit gave none. */
export function noReportComment(marker: string, sha: string, runUrl: string): string {
  return [
    marker,
    "## x402 PR checks",
    "",
    `❌ The checks did not finish for ${sha.slice(0, 9)} ([run](${runUrl})), so there is no wire or API result for this commit. The \`breaking-wire\`, \`breaking-api\` and \`spec-drift\` labels may be out of date.`,
    "",
    "Push again or re-run the workflow to retry.",
  ].join("\n");
}

/** The comment on a PR with merge conflicts. */
export function needsRebaseComment(cfg: LabelConfig, author: string | undefined, base: string): string {
  return [
    cfg.needsRebase.marker,
    `${author ? `@${author} this` : "This"} PR has merge conflicts with \`${base}\`. Please rebase it (or merge \`${base}\` in) and resolve the conflicts.`,
    "",
    "Maintainers will not review it until then, and the automated checks (wire format, API, signing) cannot run while it conflicts.",
  ].join("\n");
}
