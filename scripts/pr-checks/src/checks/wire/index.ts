/**
 * Wire-breaking check. Exports to JSON Schema and diffs, base vs head:
 *   - the Zod schemas (core, SIWx)
 *   - each SDK's own wire types: TS interfaces, Go json-tagged structs, Python pydantic models
 * plus the payment header names. Label: breaking-wire.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { Config } from "../../../pr-checks.config.ts";
import { git, haveGo, run, type ChangedFile, type Worktrees } from "../../lib/git.ts";
import { finalize, type CheckResult, type Finding } from "../../lib/report.ts";
import { diffSchemaSets } from "./json-schema-diff.ts";
import { collectHeaders, diffHeaders } from "./headers.ts";
import { affectedSources, exportSdkTypes, type SdkTypeSource } from "./sdk-types.ts";

export interface WireContext {
  repo: string;
  baseSha: string;
  headSha: string;
  /** Tool root: copies go under <toolRoot>/.work so `zod` resolves from the tool. */
  toolRoot: string;
  workDir: string;
  config: Config;
  files: ChangedFile[];
  trees: Worktrees;
  log: (msg: string) => void;
}

const SDK_SOURCE_NAMES: Record<SdkTypeSource, string> = {
  "ts-types": "TypeScript types",
  "go-types": "Go structs",
  "py-models": "Python pydantic models",
};

export const LABEL = "breaking-wire";

export async function wireCheck(ctx: WireContext): Promise<CheckResult> {
  const findings: Finding[] = [];
  const notes: string[] = [];

  for (const mod of ctx.config.wire.schemaModules) {
    const before = exportAt(ctx, ctx.baseSha, mod, "base");
    const after = exportAt(ctx, ctx.headSha, mod, "head");
    if (before.missing && after.missing) continue;
    if (before.error || after.error) {
      findings.push({
        severity: "review",
        code: "schema-export-failed",
        location: mod.name,
        message: `could not export schemas (${before.error ? "base" : "head"}): ${(before.error ?? after.error)!.slice(0, 300)}`,
      });
      continue;
    }
    if (before.missing) notes.push(`${mod.name}: schema module is new`);
    if (after.missing) {
      findings.push({ severity: "breaking", code: "schema-module-removed", location: `${mod.srcDir}/${mod.entry}`, message: "schema module removed" });
      continue;
    }
    for (const [name, err] of Object.entries(after.errors)) {
      findings.push({ severity: "review", code: "schema-unrepresentable", location: `${mod.name}.${name}`, message: err });
    }
    findings.push(...diffSchemaSets(mod.name, before.schemas, after.schemas));
  }

  // SDK wire types: only the SDKs whose sources the PR touches.
  let sources = affectedSources(ctx.files, ctx.config.wire.sdkTypes);
  if (sources.includes("go-types") && !haveGo()) {
    sources = sources.filter(s => s !== "go-types");
    findings.push({ severity: "review", code: "schema-export-failed", location: "go-types", message: "no Go toolchain on PATH: Go structs not checked" });
  }
  if (sources.length) {
    const baseTree = ctx.trees.checkout("base", ctx.baseSha);
    const headTree = ctx.trees.checkout("head", ctx.headSha);
    for (const src of sources) {
      ctx.log(`  [wire] ${SDK_SOURCE_NAMES[src]}`);
      const before = exportSdkTypes(src, baseTree, ctx.toolRoot, ctx.workDir, ctx.config.wire.sdkTypes);
      const after = exportSdkTypes(src, headTree, ctx.toolRoot, ctx.workDir, ctx.config.wire.sdkTypes);
      if (before.error || after.error) {
        findings.push({
          severity: "review",
          code: "schema-export-failed",
          location: src,
          message: `could not export ${SDK_SOURCE_NAMES[src]} (${after.error ? "head" : "base"}): ${(after.error ?? before.error)!}`,
        });
        continue;
      }
      // Import errors on both sides (missing optional deps) say nothing about the PR; new ones in head do.
      for (const [k, e] of Object.entries(after.errors ?? {})) {
        if (!(k in (before.errors ?? {}))) findings.push({ severity: "review", code: "schema-export-failed", location: `${src}:${k}`, message: e });
      }
      let fs = diffSchemaSets(src, before.schemas, after.schemas);
      if (src === "ts-types") {
        // TS types are compile-time only; runtime acceptance is decided by the Zod schemas (checked above).
        // A narrower literal type (number -> 1 | 2) is an API concern, so only shape changes stay breaking.
        const SHAPE = new Set(["field-removed", "required-field-added", "field-now-required", "object-closed", "variant-removed", "tuple-changed"]);
        fs = fs.map(f => (f.severity === "breaking" && !SHAPE.has(f.code) ? { ...f, severity: "review", message: `${f.message} (TS type only)` } : f));
      }
      findings.push(...fs);
    }
    notes.push(`SDK types checked: ${sources.map(s => SDK_SOURCE_NAMES[s]).join(", ")}`);
  }

  const w = ctx.config.wire;
  const hb = collectHeaders(ctx.repo, ctx.baseSha, w.headerSources, w.headerExcludes, w.headerPattern);
  const ha = collectHeaders(ctx.repo, ctx.headSha, w.headerSources, w.headerExcludes, w.headerPattern);
  findings.push(...diffHeaders(hb, ha));

  const drift = specDrift(findings, ctx.files, specNetworks(ctx.repo, ctx.baseSha));
  if (drift) findings.push(drift);
  const result = finalize("wire", "Wire format (schemas + headers)", findings, LABEL, { note: notes.join("; ") || undefined });
  if (drift) {
    result.labels.push(SPEC_DRIFT_LABEL);
    result.status = "flagged";
  }
  return result;
}

interface Exported {
  schemas: Record<string, any>;
  errors: Record<string, string>;
  missing?: boolean;
  error?: string;
}

function exportAt(ctx: WireContext, sha: string, mod: Config["wire"]["schemaModules"][number], side: string): Exported {
  const present = git(ctx.repo, "ls-tree", "--name-only", sha, "--", `${mod.srcDir}/${mod.entry}`).trim();
  if (!present) return { schemas: {}, errors: {}, missing: true };

  // Extract the module's source dir at this commit under the tool root.
  const dest = path.join(ctx.workDir, "schemas", side, mod.name);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const tar = run("sh", ["-c", 'set -o pipefail 2>/dev/null; git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "sh", ctx.repo, `${sha}:${mod.srcDir}`, dest]);
  if (tar.code !== 0) return { schemas: {}, errors: {}, error: tar.stderr };
  const entry = path.join(dest, mod.entry);
  if (!existsSync(entry)) return { schemas: {}, errors: {}, error: `extract failed for ${mod.srcDir}` };

  const tsx = path.join(ctx.toolRoot, "node_modules", ".bin", "tsx");
  const r = run(tsx, [path.join(ctx.toolRoot, "scripts", "export-zod-schemas.ts"), entry], { cwd: ctx.toolRoot });
  if (r.code !== 0) return { schemas: {}, errors: {}, error: r.stderr.trim().split("\n").slice(-5).join(" ") };
  const out = JSON.parse(r.stdout) as Exported;
  annotateZod(out.schemas, readFileSync(entry, "utf8"), `${mod.srcDir}/${mod.entry}`);
  return out;
}

/**
 * z.toJSONSchema() keeps no source positions. Recover them from the module
 * text: each export gets the line of its `export const NAME`, each property
 * the first `key:` line inside that export's block (or, for properties of
 * embedded schemas, anywhere in the file).
 */
export function annotateZod(schemas: Record<string, any>, text: string, file: string) {
  const lines = text.split("\n");
  const exportLine = (name: string) => lines.findIndex(l => new RegExp(`^export\\s+const\\s+${name}\\b`).test(l));
  const keyLine = (key: string, from: number, to: number) => {
    const re = new RegExp(`^\\s*["']?${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\??\\s*:`);
    for (let i = Math.max(0, from); i < Math.min(lines.length, to); i++) if (re.test(lines[i])) return i;
    return -1;
  };
  const walk = (node: any, from: number, to: number) => {
    if (Array.isArray(node)) return node.forEach(n => walk(n, from, to));
    if (!node || typeof node !== "object") return;
    if (node.properties && typeof node.properties === "object") {
      for (const [k, v] of Object.entries<any>(node.properties)) {
        if (!v || typeof v !== "object") continue;
        let i = keyLine(k, from, to);
        if (i < 0) i = keyLine(k, 0, lines.length);
        if (i >= 0 && !v["x-source"]) v["x-source"] = { file, line: i + 1 };
        walk(v, from, to);
      }
    }
    for (const [k, v] of Object.entries<any>(node)) if (k !== "properties" && k !== "x-source") walk(v, from, to);
  };
  for (const [name, schema] of Object.entries(schemas)) {
    const start = exportLine(name);
    if (start < 0) continue;
    let end = lines.findIndex((l, i) => i > start && /^export\s/.test(l));
    if (end < 0) end = lines.length;
    schema["x-source"] = { file, line: start + 1 };
    walk(schema, start, end);
  }
}


export const SPEC_DRIFT_LABEL = "spec-drift";
/** Findings that say something about the tool, not about a wire change. */
const NOT_A_CHANGE = new Set(["schema-export-failed", "schema-unrepresentable"]);

/**
 * A wire change of any severity (an added optional field too) in a PR that
 * changes no file under specs/: the implementation moves without the spec.
 */
export function specDrift(findings: Finding[], files: { path: string; oldPath?: string }[], specNets: Set<string> = new Set()): Finding | undefined {
  const changes = findings.filter(f => {
    if (NOT_A_CHANGE.has(f.code)) return false;
    // A new type in a network's mechanism, when that network already has a
    // scheme spec: a new implementation of a specified binding (e.g. the first
    // TS exact for Sui), or an internal type of it. Changed existing types
    // still count.
    if (f.code !== "schema-added") return true;
    const at = f.file ?? f.location;
    const net = at.match(/mechanisms\/([a-z0-9-]+)\//)?.[1];
    const ext = at.match(/extensions\/(?:src\/)?([a-z0-9_-]+)\//i)?.[1];
    return !((net && specNets.has(net)) || (ext && specNets.has(`ext:${specKey(ext)}`)));
  });
  if (!changes.length) return undefined;
  if (files.some(f => [f.path, f.oldPath].some(p => p?.startsWith("specs/")))) return undefined;
  const where = [...new Set(changes.map(f => (f.file ? path.dirname(f.file).split("/").slice(0, 4).join("/") : f.location.split(/[.#:]/)[0])))].slice(0, 6).join(", ");
  return {
    severity: "review",
    code: "wire-change-without-spec",
    location: "specs/",
    message: `${changes.length} wire change(s) (${where}) but no file under specs/ changed: update the spec, or say in the PR why it does not need it`,
  };
}

/** Extension names compared loosely: "offer-and-receipt" = "offerreceipt". */
export const specKey = (s: string) => s.toLowerCase().replace(/^extension-/, "").replace(/\band\b/g, "").replace(/[^a-z0-9]/g, "");

/**
 * What already has a spec on a commit: networks with a scheme spec
 * (specs/schemes/<scheme>/scheme_<scheme>_<network>.md) and extensions
 * (specs/extensions/<name>.md, as "ext:<key>").
 */
export function specNetworks(repo: string, sha: string): Set<string> {
  const out = new Set<string>();
  const r = run("git", ["-C", repo, "ls-tree", "-r", "--name-only", sha, "--", "specs/schemes", "specs/extensions"]);
  for (const f of r.stdout.split("\n")) {
    const m = f.match(/\/scheme_[a-z0-9_-]+_([a-z0-9-]+)\.md$/);
    if (m) out.add(m[1]);
    const e = f.match(/^specs\/extensions\/([^/]+)\.md$/);
    if (e) out.add(`ext:${specKey(e[1])}`);
  }
  return out;
}
