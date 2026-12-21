/**
 * Export each SDK's wire types (outside Zod) to JSON Schema at one commit:
 *   ts-types   TypeScript interfaces/type aliases (compiler API, no build)
 *   go-types   Go structs with json tags (gotools/wireschema)
 *   py-models  Python pydantic models (model_json_schema)
 * The schemas then go through the same differ as the Zod schemas.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { Config } from "../../../pr-checks.config.ts";
import { run, type ChangedFile } from "../../lib/git.ts";

export interface Exported {
  schemas: Record<string, any>;
  errors: Record<string, string>;
  error?: string;
}

export type SdkTypeSource = "ts-types" | "go-types" | "py-models";

/** Which sources the PR's changed files can affect. */
export function affectedSources(files: ChangedFile[], cfg: Config["wire"]["sdkTypes"]): SdkTypeSource[] {
  const paths = files.flatMap(f => [f.path, f.oldPath].filter(Boolean) as string[]);
  const out: SdkTypeSource[] = [];
  const tsIn = picomatch(cfg.typescript.globs.filter(g => !g.startsWith("!")), { dot: true });
  const tsOut = picomatch(cfg.typescript.globs.filter(g => g.startsWith("!")).map(g => g.slice(1)), { dot: true });
  if (paths.some(p => tsIn(p) && !tsOut(p) && /\.ts$/.test(p) && !/\.(test|spec)\.ts$/.test(p))) out.push("ts-types");
  const go = picomatch(cfg.go.triggers, { dot: true });
  if (paths.some(p => go(p) && !/_test\.go$/.test(p) && !p.startsWith("go/legacy/"))) out.push("go-types");
  const py = picomatch(cfg.python.triggers, { dot: true });
  if (paths.some(p => py(p) && !/(^|\/)tests?\//.test(p))) out.push("py-models");
  return out;
}

export function exportSdkTypes(source: SdkTypeSource, tree: string, toolRoot: string, workDir: string, cfg: Config["wire"]["sdkTypes"]): Exported {
  switch (source) {
    case "ts-types":
      return exportTs(tree, toolRoot, cfg.typescript);
    case "go-types":
      return exportGo(tree, toolRoot, cfg.go);
    case "py-models":
      return exportPy(tree, toolRoot, workDir, cfg.python);
  }
}

function parse(r: { code: number; stdout: string; stderr: string }): Exported {
  if (r.code !== 0) return { schemas: {}, errors: {}, error: (r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ").slice(0, 500) };
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { schemas: {}, errors: {}, error: `unparseable output: ${r.stdout.slice(0, 200)}` };
  }
}

function exportTs(tree: string, toolRoot: string, cfg: Config["wire"]["sdkTypes"]["typescript"]): Exported {
  const tsx = path.join(toolRoot, "node_modules", ".bin", "tsx");
  const r = run(tsx, [path.join(toolRoot, "scripts", "ts-types-export.ts"), tree, cfg.namePattern, cfg.excludePattern, ...cfg.globs], { cwd: toolRoot });
  const out = parse(r);
  // Key by package-relative location so the key survives a moved repo root.
  out.schemas = Object.fromEntries(Object.entries(out.schemas).map(([k, v]) => [k.replace(/^typescript\/packages\//, ""), v]));
  return out;
}

function goTool(toolRoot: string): string | undefined {
  const bin = process.env.PR_CHECKS_WIRESCHEMA ?? path.join(toolRoot, ".tools", "bin", "wireschema");
  if (existsSync(bin)) return bin;
  const b = run("go", ["build", "-o", bin, "./wireschema"], { cwd: path.join(toolRoot, "gotools") });
  return b.code === 0 ? bin : undefined;
}

function exportGo(tree: string, toolRoot: string, cfg: Config["wire"]["sdkTypes"]["go"]): Exported {
  const bin = goTool(toolRoot);
  if (!bin) return { schemas: {}, errors: {}, error: "could not build gotools/wireschema (is Go installed?)" };
  const r = run(bin, cfg.patterns, { cwd: path.join(tree, cfg.moduleDir), env: { ...process.env, GOFLAGS: "-mod=mod", GOWORK: "off" } });
  const out = parse(r);
  // Drop the module path prefix: "github.com/x402-foundation/x402/go/v2/types.PaymentRequirements" -> "types.PaymentRequirements".
  const mod = readFileSync(path.join(tree, cfg.moduleDir, "go.mod"), "utf8").match(/^module\s+(\S+)/m)?.[1] ?? "";
  const strip = (k: string) => (k.startsWith(mod + "/") ? k.slice(mod.length + 1) : k.startsWith(mod + ".") ? "(root)" + k.slice(mod.length) : k);
  out.schemas = Object.fromEntries(Object.entries(out.schemas).map(([k, v]) => [strip(k), prefixSources(v, cfg.moduleDir)]));
  out.errors = Object.fromEntries(Object.entries(out.errors ?? {}).map(([k, v]) => [strip(k), v]));
  return out;
}

function exportPy(tree: string, toolRoot: string, workDir: string, cfg: Config["wire"]["sdkTypes"]["python"]): Exported {
  // Install the package's own dependencies (plus the chain extras) into a cached uv environment.
  const pyproject = path.join(tree, cfg.searchPath, cfg.package, "pyproject.toml");
  const reqFile = path.join(workDir, `py-reqs-${path.basename(tree)}.txt`);
  mkdirSync(workDir, { recursive: true });
  const reqs = run("python3", [
    "-I",
    "-c",
    "import sys,tomllib;d=tomllib.load(open(sys.argv[1],'rb'))['project'];deps=list(d.get('dependencies',[]))\n" +
      "for e in sys.argv[2:]: deps+=d.get('optional-dependencies',{}).get(e,[])\nprint('\\n'.join(dict.fromkeys(deps)))",
    pyproject,
    ...cfg.extras,
  ]);
  if (reqs.code !== 0) return { schemas: {}, errors: {}, error: `could not read ${pyproject}: ${reqs.stderr.slice(-200)}` };
  writeFileSync(reqFile, reqs.stdout);
  const cmd = process.env.PR_CHECKS_PYDANTIC_PYTHON?.split(" ") ?? ["uvx", "--with-requirements", reqFile, "python", "-I"];
  const r = run(cmd[0], [...cmd.slice(1), path.join(toolRoot, "scripts", "pydantic_export.py"), path.join(tree, cfg.searchPath), cfg.package, ...cfg.globs], {
    cwd: workDir,
    env: { ...process.env, SOURCE_PREFIX: cfg.searchPath },
  });
  return parse(r);
}

/** Make "x-source" file paths repo-relative by prefixing the directory the exporter ran in. */
export function prefixSources(node: any, prefix: string): any {
  if (Array.isArray(node)) return node.map(n => prefixSources(n, prefix));
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === "x-source" && v && typeof (v as any).file === "string" ? { ...(v as any), file: `${prefix}/${(v as any).file}` } : prefixSources(v, prefix);
  }
  return out;
}
