/**
 * Flags PRs that touch signing / signature-verification code, so they get a
 * security-minded reviewer. Two signals per changed file:
 *   1. its path matches a signing-related glob (signers/, *verify*, facilitator, contracts…)
 *   2. an added or removed line matches a signing keyword (signTypedData, ecrecover, ed25519…)
 * Label: touches-signing. Severity is "review": this never means "wrong".
 */
import picomatch from "picomatch";
import type { Config } from "../../pr-checks.config.ts";
import { unifiedDiff, type ChangedFile } from "../lib/git.ts";
import { finalize, type CheckResult, type Finding } from "../lib/report.ts";

export const LABEL = "touches-signing";

const CODE_EXT = /\.(ts|tsx|js|mjs|cjs|go|py|java|kt|rs|sol|move)$/;

export function signingCheck(
  repo: string,
  from: string,
  to: string,
  files: ChangedFile[],
  cfg: Config["signing"],
): CheckResult {
  const isIgnored = picomatch(cfg.ignoreGlobs, { dot: true });
  const pathHit = picomatch(cfg.pathGlobs, { dot: true, nocase: true });
  const lineRes = cfg.linePatterns.map(p => new RegExp(p, "i"));

  const candidates = files.filter(f => CODE_EXT.test(f.path) && !isIgnored(f.path));
  const findings: Finding[] = [];
  if (!candidates.length) return finalize("signing", "Signing / verification code", findings, LABEL, { flagOn: ["review"] });

  // Whitespace-only changes (gofmt re-aligning a struct, re-wrapping) are not
  // signing changes. Python keeps them: indentation changes what code runs.
  const py = candidates.filter(f => f.path.endsWith(".py")).map(f => f.path);
  const rest = candidates.filter(f => !f.path.endsWith(".py")).map(f => f.path);
  const diff = (py.length ? unifiedDiff(repo, from, to, py) : "") + (rest.length ? unifiedDiff(repo, from, to, rest, { ignoreWhitespace: true }) : "");
  const hits = scanDiff(diff, lineRes);

  for (const f of candidates) {
    const reasons: string[] = [];
    if (pathHit(f.path) || (f.oldPath && pathHit(f.oldPath))) reasons.push("path matches a signing glob");
    const h = hits.get(f.path);
    if (h && h.terms.size) {
      reasons.push(`changed lines mention ${[...h.terms].slice(0, 5).join(", ")}${h.terms.size > 5 ? ", …" : ""} (${h.lines} line${h.lines === 1 ? "" : "s"})`);
    }
    if (!reasons.length) continue;
    const pos = h?.first ?? h?.firstChange;
    const side = pos?.side ?? (f.status === "D" ? "base" : "head");
    findings.push({
      severity: "review",
      code: f.status === "D" ? "signing-file-deleted" : f.status === "A" ? "signing-file-added" : "signing-file-changed",
      location: f.path,
      message: reasons.join("; "),
      file: side === "base" && f.oldPath ? f.oldPath : f.path,
      line: pos?.line,
      side,
    });
  }
  return finalize("signing", "Signing / verification code", findings, LABEL, { flagOn: ["review"] });
}

/** Parse a --unified=0 diff and record which keyword patterns hit added/removed lines per file. */
export interface DiffHits {
  terms: Set<string>;
  lines: number;
  /** First matching line: its number on the side it was found ("head" for added, "base" for removed). */
  first?: { line: number; side: "base" | "head" };
  /** First changed line of the file, keyword or not. */
  firstChange?: { line: number; side: "base" | "head" };
}

export function scanDiff(diff: string, patterns: RegExp[]): Map<string, DiffHits> {
  const out = new Map<string, DiffHits>();
  let file: string | undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const line of diff.split("\n")) {
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) {
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      file = p === "/dev/null" ? file : p.replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4);
      if (p !== "/dev/null") file = p.replace(/^a\//, ""); // deleted files keep the old path
      continue;
    }
    if (!file || !(line.startsWith("+") || line.startsWith("-"))) continue;
    const added = line.startsWith("+");
    const here = added ? { line: newLine++, side: "head" as const } : { line: oldLine++, side: "base" as const };
    const body = line.slice(1);
    const entry = out.get(file) ?? { terms: new Set<string>(), lines: 0 };
    entry.firstChange ??= here;
    out.set(file, entry);
    if (/^\s*(\/\/|#|\*|\/\*)/.test(body)) continue; // comments
    let hit = false;
    for (const re of patterns) {
      const m = body.match(re);
      if (m) {
        const e = out.get(file) ?? { terms: new Set<string>(), lines: 0 };
        e.first ??= here;
        e.terms.add(m[0].trim());
        out.set(file, e);
        hit = true;
      }
    }
    if (hit) out.get(file)!.lines++;
  }
  return out;
}
