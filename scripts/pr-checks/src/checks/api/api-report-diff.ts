/**
 * Diff two API Extractor reports (.api.md) declaration by declaration.
 *
 * API Extractor writes every exported declaration as a block of TypeScript
 * separated by blank lines. We key blocks by declared name and compare:
 *   - declaration removed                         -> breaking
 *   - declaration changed and some old line gone  -> breaking (a signature / member someone used changed)
 *   - declaration changed, only lines added       -> review  (new member; breaks implementers of interfaces
 *                                                    unless it is optional, which is reported as info)
 *   - declaration added                           -> info
 * It is a text heuristic on top of the compiler's normalized output, so
 * "breaking" means "a human should look"; it errs on the side of flagging.
 */
import type { Finding } from "../../lib/report.ts";

export interface ApiDecl {
  name: string;
  kind: string;
  lines: string[];
}

const DECL_RE =
  /^export\s+(?:declare\s+)?(?:abstract\s+)?(class|interface|type|function|const|let|var|enum|namespace|default)\s+([A-Za-z0-9_$]+)?/m;

export function parseApiReport(md: string): Map<string, ApiDecl> {
  const m = md.match(/```ts\n([\s\S]*?)\n```/);
  const body = m ? m[1] : md;
  const decls = new Map<string, ApiDecl>();
  // Top-level blocks are separated by blank lines; members inside a class never contain blank lines in AE output.
  for (const block of body.split(/\n\s*\n/)) {
    const lines = block
      .split("\n")
      .filter(l => !/^\s*\/\//.test(l)) // AE annotations: // @public, // Warning: …
      .map(l => l.replace(/\s+$/, ""))
      .filter(Boolean);
    if (!lines.length) continue;
    const text = lines.join("\n");
    if (/^import\s/.test(text)) continue;
    const d = text.match(DECL_RE);
    let name: string;
    let kind: string;
    if (d) {
      kind = d[1];
      name = d[2] ?? "default";
    } else if (/^export\s*\{/.test(text)) {
      kind = "reexport";
      name = text.replace(/\s+/g, " ");
    } else {
      // Non-exported helper declaration pulled in by AE (e.g. "declare const x")
      const h = text.match(/^(?:declare\s+)?(?:abstract\s+)?(class|interface|type|function|const|enum|namespace)\s+([A-Za-z0-9_$]+)/);
      kind = h?.[1] ?? "other";
      name = h?.[2] ?? text.slice(0, 60);
    }
    const key = `${kind === "namespace" ? "ns:" : ""}${name}`;
    const prev = decls.get(key);
    if (prev) prev.lines.push(...lines); // overloads
    else decls.set(key, { name, kind, lines });
  }
  return decls;
}

export function diffApiReports(before: string, after: string, location: string): Finding[] {
  const a = parseApiReport(before);
  const b = parseApiReport(after);
  const findings: Finding[] = [];
  for (const [key, da] of a) {
    const db = b.get(key);
    const loc = `${location}#${da.name}`;
    if (!db) {
      findings.push({ severity: "breaking", code: "export-removed", location: loc, message: `${da.kind} ${da.name} removed` });
      continue;
    }
    const la = da.lines.map(normalize);
    const lb = db.lines.map(normalize);
    const setB = new Set(lb);
    const setA = new Set(la);
    const removed = la.filter(l => !setB.has(l));
    const added = lb.filter(l => !setA.has(l));
    if (!removed.length && !added.length) continue;
    if (removed.length) {
      findings.push({
        severity: "breaking",
        code: "signature-changed",
        location: loc,
        message: `${da.kind} ${da.name} changed: ${short(removed)} → ${added.length ? short(added) : "(gone)"}`,
      });
    } else {
      const allOptional = added.every(l => /^\s*(readonly\s+)?[A-Za-z0-9_$"']+\?\s*:/.test(l) || /\?\s*:\s*[^,)]*[,)]/.test(l));
      const sev = da.kind === "class" || da.kind === "enum" || allOptional ? "info" : "review";
      findings.push({
        severity: sev,
        code: "members-added",
        location: loc,
        message: `${da.kind} ${da.name} gained: ${short(added)}${da.kind === "interface" && !allOptional ? " (required member: breaks code that implements this interface)" : ""}`,
      });
    }
  }
  for (const [key, db] of b) {
    if (!a.has(key)) findings.push({ severity: "info", code: "export-added", location: `${location}#${db.name}`, message: `${db.kind} ${db.name} added` });
  }
  return findings;
}

function normalize(l: string) {
  return l.trim().replace(/\s+/g, " ").replace(/;$/, "");
}

function short(lines: string[]) {
  const s = lines.slice(0, 3).join(" ⏎ ");
  const t = s.length > 300 ? s.slice(0, 297) + "…" : s;
  return `\`${t}\`${lines.length > 3 ? ` (+${lines.length - 3} more lines)` : ""}`;
}
