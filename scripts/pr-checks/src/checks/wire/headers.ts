/**
 * Payment header names (PAYMENT-REQUIRED, PAYMENT-SIGNATURE, X-PAYMENT, …)
 * collected per source group (spec, typescript, go, python) at two commits.
 * A name that disappears from a group is a wire break; a name that appears in
 * the same group at the same time is reported as a probable rename.
 */
import { git } from "../../lib/git.ts";
import { at, type Finding } from "../../lib/report.ts";

/** Where a header name was seen first in a group. */
export interface HeaderHit {
  name: string;
  file?: string;
  line?: number;
}
/** group -> lowercased name -> first hit (accepts a plain string name too, for tests). */
export type HeaderSets = Record<string, Map<string, HeaderHit | string>>;

const nameOf = (h: HeaderHit | string | undefined) => (typeof h === "string" ? h : h?.name ?? "");
const posOf = (h: HeaderHit | string | undefined) => (typeof h === "object" && h?.file ? { file: h.file, line: h.line } : undefined);

export function collectHeaders(
  repo: string,
  sha: string,
  sources: Record<string, string[]>,
  excludes: string[],
  pattern: string,
): HeaderSets {
  const re = new RegExp(pattern, "g");
  const result: HeaderSets = {};
  for (const [group, globs] of Object.entries(sources)) {
    const pathspecs = [
      ...globs.map(g => `:(glob)${g}`),
      ...excludes.map(g => `:(glob,exclude)${g}`),
    ];
    let out = "";
    try {
      // git grep at a commit: reads the object store, no checkout needed.
      // -n -o: "<sha>:<path>:<line>:<match>" for every match.
      out = git(repo, "grep", "-I", "-n", "-o", "-E", pattern, sha, "--", ...pathspecs);
    } catch (e: any) {
      if (e?.status !== 1) throw e; // 1 = no matches
    }
    const names = new Map<string, HeaderHit | string>();
    for (const row of out.split("\n")) {
      const m = row.match(/^[0-9a-f]+:(.+?):(\d+):(.*)$/);
      if (!m) continue;
      for (const mm of m[3].matchAll(re)) {
        const name = mm[0].slice(1, -1);
        if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), { name, file: m[1], line: Number(m[2]) });
      }
    }
    result[group] = names;
  }
  return result;
}

export function diffHeaders(before: HeaderSets, after: HeaderSets): Finding[] {
  const findings: Finding[] = [];
  for (const group of Object.keys(before)) {
    const a = before[group];
    const b = after[group] ?? new Map();
    const removed = [...a.keys()].filter(k => !b.has(k));
    const added = [...b.keys()].filter(k => !a.has(k));
    for (const k of removed) {
      const n = nameOf(a.get(k));
      const rename = added.length ? ` (probable rename to ${added.map(x => nameOf(b.get(x))).join(", ")})` : "";
      findings.push(at({
        severity: "breaking",
        code: added.length ? "header-renamed" : "header-removed",
        location: `${group}:${n}`,
        message: `header ${n} no longer appears in ${group} sources${rename}`,
      }, posOf(a.get(k)), "base"));
    }
    for (const k of added) {
      const n = nameOf(b.get(k));
      findings.push(at({
        severity: removed.length ? "breaking" : "review",
        code: "header-added",
        location: `${group}:${n}`,
        message: `new header ${n} in ${group} sources; check the other SDKs and the spec agree`,
      }, posOf(b.get(k))));
    }
    // Same name, different spelling: harmless over HTTP, but flag for consistency.
    for (const k of a.keys()) {
      if (b.has(k) && nameOf(a.get(k)) !== nameOf(b.get(k))) {
        findings.push(at({ severity: "info", code: "header-case-changed", location: `${group}:${nameOf(b.get(k))}`, message: `${nameOf(a.get(k))} -> ${nameOf(b.get(k))}` }, posOf(b.get(k))));
      }
    }
  }
  // Cross-group drift in the head commit: a header an SDK uses that the spec does not name.
  const spec = after.spec;
  if (spec) {
    for (const [group, names] of Object.entries(after)) {
      if (group === "spec") continue;
      for (const [k, v] of names) {
        if (!spec.has(k) && !(before[group]?.has(k))) {
          findings.push(at({ severity: "review", code: "header-not-in-spec", location: `${group}:${nameOf(v)}`, message: `${nameOf(v)} is used by ${group} but not named in specs/` }, posOf(v)));
        }
      }
    }
  }
  return findings;
}
