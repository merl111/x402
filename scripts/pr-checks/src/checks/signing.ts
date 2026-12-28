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

const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|go|py|java|kt|rs|sol|move)$/;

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

/** The path in a `--- a/x` or `+++ b/x` line. Git ends it with a tab if it has a space, and quotes it if it has special characters. */
function headerPath(line: string): string {
  let p = line.slice(4).replace(/\t$/, "");
  if (p.startsWith('"') && p.endsWith('"')) {
    const esc: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
    p = p.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (esc[c] ?? c)));
  }
  return p === "/dev/null" ? p : p.replace(/^[ab]\//, "");
}

/**
 * The part of a changed line that is not clearly a comment. A diff shows no
 * surrounding lines, so when in doubt the text counts as code: a label too
 * many is better than a change that hides behind a comment sign.
 */
export function codePart(line: string, file: string): string {
  if (file.endsWith(".py")) return /^\s*#/.test(line) ? "" : line;
  // A carriage return or U+2028 / U+2029 ends a line (and a `//` comment) in JavaScript.
  return line
    .split(/[\r\u2028\u2029]/)
    .map(part => {
      let s = part.trimStart();
      // Leading `/* … */` blocks, and the end of a block that started on an earlier line.
      for (;;) {
        const end = /^(\/\*|\*|\/\/)/.test(s) ? s.indexOf("*/", s.startsWith("/*") ? 2 : 0) : -1;
        if (end < 0) break;
        s = s.slice(end + 2).trimStart();
      }
      if (s.startsWith("/*")) return "";
      // `// …` is a comment, unless it is text in a template literal.
      if (s.startsWith("//")) return s.includes("${") ? s : "";
      // `* …` is the body of a doc comment, or a multiplication: only a call matters then.
      if (s.startsWith("*")) return /[\w$\])]\(/.test(s) ? s : "";
      return s;
    })
    .join("\n");
}

export function scanDiff(diff: string, patterns: RegExp[]): Map<string, DiffHits> {
  const out = new Map<string, DiffHits>();
  let file: string | undefined;
  let oldLine = 0;
  let newLine = 0;
  // Lines left in the current hunk. Inside one, a line such as "+++ i;" is an
  // added "++ i;", not a file header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (h) {
        oldLine = Number(h[1]);
        oldLeft = Number(h[2] ?? 1);
        newLine = Number(h[3]);
        newLeft = Number(h[4] ?? 1);
      } else if (line.startsWith("+++ ") || line.startsWith("--- ")) {
        const p = headerPath(line);
        if (p !== "/dev/null") file = p; // deleted files keep the old path
      }
      continue;
    }
    if (!file || !(line.startsWith("+") || line.startsWith("-"))) continue;
    const added = line.startsWith("+");
    if (added) newLeft--;
    else oldLeft--;
    const here = added ? { line: newLine++, side: "head" as const } : { line: oldLine++, side: "base" as const };
    const body = line.slice(1);
    const entry = out.get(file) ?? { terms: new Set<string>(), lines: 0 };
    entry.firstChange ??= here;
    out.set(file, entry);
    const code = codePart(body, file);
    if (!code) continue;
    let hit = false;
    for (const re of patterns) {
      const m = code.match(re);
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
