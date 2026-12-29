/**
 * Shared result model. Every check returns a CheckResult; the CLI combines
 * them into one report (JSON for machines, Markdown for the PR comment) and
 * the set of labels to apply.
 */

export type Severity = "breaking" | "review" | "info";

export interface Finding {
  severity: Severity;
  /** Short machine-friendly code, e.g. "field-removed". */
  code: string;
  /** Where: schema path, package/symbol, or file. */
  location: string;
  message: string;
  /** Source file (repo-relative) where the change sits, when it can be pinned down. */
  file?: string;
  /** 1-based line in that file. */
  line?: number;
  /** Which commit file/line refer to: "head" (default) or "base" (for things that were removed). */
  side?: "base" | "head";
  /** Check that produced the finding (set by the CLI from the CheckResult id). */
  check?: string;
}

export interface SourcePos {
  file: string;
  line?: number;
}

/** Attach a source position to a finding; base for removals, head otherwise. */
export function at(f: Finding, pos: SourcePos | undefined, side: "base" | "head" = "head"): Finding {
  if (!pos?.file) return f;
  return { ...f, file: pos.file, line: pos.line, side };
}

export function sourceUrl(repoSlug: string, r: { baseSha: string; headSha: string }, f: Finding): string | undefined {
  if (!f.file) return undefined;
  const sha = f.side === "base" ? r.baseSha : r.headSha;
  return `https://github.com/${repoSlug}/blob/${sha}/${f.file}${f.line ? `#L${f.line}` : ""}`;
}

export function sourceLabel(f: Finding): string | undefined {
  if (!f.file) return undefined;
  return `${f.file}${f.line ? `:${f.line}` : ""}${f.side === "base" ? " (base)" : ""}`;
}

export interface CheckResult {
  /** Stable id, e.g. "wire", "api-ts", "signing". */
  id: string;
  title: string;
  /**
   * "ok" = ran and nothing to report, "flagged" = has breaking/review findings,
   * "incomplete" = part of it could not run on this PR (the code does not
   * build, say), so "nothing found" means nothing; "error" = the check crashed.
   */
  status: "ok" | "flagged" | "skipped" | "incomplete" | "error";
  /** Labels this check wants on the PR (only when flagged). */
  labels: string[];
  findings: Finding[];
  /** Free-form note, e.g. why the check was skipped or the error text. */
  note?: string;
  durationMs?: number;
}

export interface Report {
  base: string;
  head: string;
  baseSha: string;
  headSha: string;
  changedFiles: number;
  labels: string[];
  results: CheckResult[];
  /** Why no check ran, e.g. a docs-only PR. */
  skipped?: string;
}

/** Findings that say a check could not compare something. */
const COULD_NOT_RUN = new Set(["schema-export-failed", "apidiff-failed", "griffe-failed", "build-failed", "api-extractor-failed"]);

/** Whether part of a check did not run. Also true for a flagged check that found something in the rest. */
export const isIncomplete = (r: CheckResult) => r.status === "error" || r.status === "incomplete" || r.findings.some(f => COULD_NOT_RUN.has(f.code));

/** Labels (as the checks name them) that cannot be ruled out, because their check did not run completely. */
export function undecidedLabels(results: CheckResult[]): string[] {
  const set = new Set(results.flatMap(r => r.labels));
  const out = results.filter(isIncomplete).flatMap(r => (r.id === "wire" ? ["breaking-wire", "spec-drift"] : r.id.startsWith("api") ? ["breaking-api"] : []));
  return [...new Set(out)].filter(l => !set.has(l)).sort();
}

export function finalize(
  id: string,
  title: string,
  findings: Finding[],
  label: string,
  opts: { flagOn?: Severity[]; note?: string } = {},
): CheckResult {
  const flagOn = opts.flagOn ?? ["breaking"];
  const flagged = findings.some(f => flagOn.includes(f.severity));
  return {
    id,
    title,
    status: flagged ? "flagged" : findings.some(f => COULD_NOT_RUN.has(f.code)) ? "incomplete" : "ok",
    labels: flagged ? [label] : [],
    findings,
    note: opts.note,
  };
}

export function skipped(id: string, title: string, note: string): CheckResult {
  return { id, title, status: "skipped", labels: [], findings: [], note };
}

export function errored(id: string, title: string, err: unknown): CheckResult {
  const note = err instanceof Error ? err.message : String(err);
  return { id, title, status: "error", labels: [], findings: [], note };
}

const SEV_ORDER: Severity[] = ["breaking", "review", "info"];

export function toMarkdown(r: Report, maxPerCheck = 40, repoSlug = "x402-foundation/x402"): string {
  const out: string[] = [];
  out.push("<!-- x402-pr-checks -->");
  out.push("## x402 PR checks");
  out.push("");
  out.push(
    `Compared \`${r.base}\` (${r.baseSha.slice(0, 9)}) to \`${r.head}\` (${r.headSha.slice(0, 9)}), ${r.changedFiles} changed file${r.changedFiles === 1 ? "" : "s"}.`,
  );
  out.push("");
  if (r.skipped) {
    out.push(`**Checks skipped:** ${r.skipped}`);
    out.push("");
    if (!r.results.length) return out.join("\n");
  }
  out.push(r.labels.length ? `**Labels from these checks:** ${r.labels.map(l => `\`${l}\``).join(" ")}` : "**Labels from these checks:** none");
  out.push("");
  const incomplete = r.results.filter(isIncomplete);
  if (incomplete.length) {
    out.push(`**Could not run completely:** ${incomplete.map(c => c.title).join(", ")}. A missing label does not mean that nothing breaks: see the findings below, fix the build and push again.`);
    out.push("");
  }
  out.push("| Check | Result | Breaking | Review | Info |");
  out.push("|---|---|---|---|---|");
  for (const c of r.results) {
    const n = (s: Severity) => c.findings.filter(f => f.severity === s).length;
    // "ok" next to a review count reads like nothing to look at.
    const status = c.status === "ok" && n("review") ? "review" : c.status;
    out.push(`| ${c.title} | ${status} | ${n("breaking")} | ${n("review")} | ${n("info")} |`);
  }
  for (const c of r.results) {
    if (!c.findings.length && !c.note) continue;
    out.push("");
    out.push(`### ${c.title}`);
    if (c.note) out.push(`_${c.note}_`);
    const sorted = [...c.findings].sort(
      (a, b) => SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(b.severity),
    );
    // The same change often shows up in every schema that embeds the changed one: show it once.
    const groups = new Map<string, Finding[]>();
    for (const f of sorted) {
      const k = `${f.severity}|${f.code}|${f.message}`;
      groups.set(k, [...(groups.get(k) ?? []), f]);
    }
    const all = [...groups.values()];
    const shown = all.slice(0, maxPerCheck);
    if (shown.length) {
      out.push("");
      out.push(`<details${c.status === "flagged" || isIncomplete(c) ? " open" : ""}><summary>Findings (${c.findings.length})</summary>`);
      out.push("");
      for (const g of shown) {
        const f = g[0];
        const link = (x: Finding) => (x.file ? `[\`${sourceLabel(x)}\`](${sourceUrl(repoSlug, r, x)})` : `\`${x.location}\``);
        const others = [...new Set(g.map(link))].filter(l => l !== link(f));
        const more = others.length ? ` _(also at ${others.length} other location${others.length > 1 ? "s" : ""}: ${others.slice(0, 3).join(", ")}${others.length > 3 ? ", …" : ""})_` : "";
        const where = f.file ? ` (${link(f)})` : "";
        out.push(`- **${f.severity}** \`${c.id}\` › \`${f.code}\` \`${f.location}\`: ${escapeMd(f.message)}${where}${more}`);
      }
      if (all.length > shown.length) out.push(`- …and ${all.length - shown.length} more (see report.json)`);
      out.push("");
      out.push("</details>");
    }
  }
  out.push("");
  return out.join("\n");
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}
