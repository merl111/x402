/**
 * Find where a symbol is declared at a commit, with `git grep -n` on the object
 * store (no checkout needed). Used to give API findings a file and line.
 */
import { run } from "./git.ts";
import type { SourcePos } from "./report.ts";

const cache = new Map<string, SourcePos | undefined>();

function grep(repo: string, sha: string, pattern: string, pathspecs: string[]): { file: string; line: number; text: string }[] {
  const r = run("git", ["-C", repo, "grep", "-n", "-I", "-E", pattern, sha, "--", ...pathspecs]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .map(l => l.match(/^[0-9a-f]+:(.+?):(\d+):(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map(m => ({ file: m[1], line: Number(m[2]), text: m[3] }));
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** TypeScript: `export class|interface|type|function|const|enum Name` under dir (tests excluded). */
export function locateTs(repo: string, sha: string, dir: string, name: string): SourcePos | undefined {
  const key = `ts|${sha}|${dir}|${name}`;
  if (cache.has(key)) return cache.get(key);
  const hits = grep(
    repo,
    sha,
    `^\\s*(export\\s+)?(declare\\s+)?(default\\s+)?(abstract\\s+)?(async\\s+)?(class|interface|type|function\\*?|const|let|var|enum|namespace)\\s+${esc(name)}\\b`,
    [`:(glob)${dir}/**/*.ts`, ":(glob,exclude)**/*.test.ts", ":(glob,exclude)**/test/**", ":(glob,exclude)**/*.d.ts"],
  );
  // Prefer an exported declaration in src/.
  hits.sort((a, b) => score(b) - score(a));
  const pos = hits[0] ? { file: hits[0].file, line: hits[0].line } : undefined;
  cache.set(key, pos);
  return pos;

  function score(h: { file: string; text: string }) {
    return (/^\s*export\b/.test(h.text) ? 2 : 0) + (h.file.includes("/src/") ? 1 : 0);
  }
}

/**
 * Go: an apidiff symbol such as "Name", "./pkg.Name", "./pkg.(*T).Method" or
 * "./pkg.T.Field", inside the module at modDir.
 */
export function locateGo(repo: string, sha: string, modDir: string, symbol: string): SourcePos | undefined {
  const key = `go|${sha}|${modDir}|${symbol}`;
  if (cache.has(key)) return cache.get(key);
  let pkg = "";
  let rest = symbol;
  const m = symbol.match(/^\.\/(.+?)\.((?:\(\*?\w+\)|\w+)(?:\.\w+)?)(?:,.*)?$/);
  if (m) {
    pkg = m[1];
    rest = m[2];
  }
  rest = rest.split(",")[0].trim();
  const dir = pkg ? `${modDir}/${pkg}` : modDir;
  // Only files directly in the package directory, not sub-packages.
  const specs = [`:(glob)${dir}/*.go`, ":(glob,exclude)**/*_test.go"];
  let pos: SourcePos | undefined;
  const method = rest.match(/^\(\*?(\w+)\)\.(\w+)$/);
  const dotted = rest.match(/^(\w+)\.(\w+)$/);
  if (method) {
    pos = first(grep(repo, sha, `^func \\([^)]*\\b${esc(method[1])}(\\[[^]]*\\])?\\) ${esc(method[2])}\\b`, specs));
  } else if (dotted) {
    // T.Field or T.Method: the field line inside `type T struct { … }`, else a method.
    const typeHit = first(grep(repo, sha, `^type ${esc(dotted[1])}\\b`, specs));
    const fieldHits = grep(repo, sha, `^\\s+${esc(dotted[2])}\\b`, typeHit ? [`:(glob)${typeHit.file}`] : specs);
    pos =
      (typeHit && first(fieldHits.filter(h => h.file === typeHit.file && h.line > typeHit.line!))) ??
      first(grep(repo, sha, `^func \\([^)]*\\b${esc(dotted[1])}\\) ${esc(dotted[2])}\\b`, specs)) ??
      typeHit;
  } else if (/^\w+$/.test(rest)) {
    pos =
      first(grep(repo, sha, `^(type|func|var|const) ${esc(rest)}\\b`, specs)) ??
      first(grep(repo, sha, `^\\s+${esc(rest)}\\s*(=|\\w|\\[|\\*)`, specs)); // inside const ( … ) / var ( … ) blocks
  }
  cache.set(key, pos);
  return pos;
}

function first(hits: { file: string; line: number }[]): SourcePos | undefined {
  const h = hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)[0];
  return h ? { file: h.file, line: h.line } : undefined;
}
