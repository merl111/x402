/**
 * TypeScript API check: for every package the PR touches, get its type
 * declarations at base and head, run API Extractor on each `exports` entry
 * point, and diff the reports.
 *
 * Speed:
 *   - Declarations come from `tsc --emitDeclarationOnly` per package (about 2 s)
 *     instead of the package's full tsup build with its d.ts rollup (about 20 s).
 *     PR_CHECKS_TS_BUILD=full restores the tsup build; a package whose fast emit
 *     misses an entry point falls back to it on its own.
 *   - Base and head are prepared at the same time.
 *   - API Extractor runs once per package and side for all entry points.
 *   - Base reports are cached per package (see BaseCache), and CI fills the
 *     cache on every push to main, so a PR usually builds only its own side.
 *     PR_CHECKS_NO_CACHE=1 ignores it.
 *   - PR_CHECKS_TSC_NOCHECK=1 passes --noCheck to tsc: faster, but an unresolved
 *     import silently becomes `any`.
 *   - PR_CHECKS_TS_JOBS limits the API Extractor processes.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os, { availableParallelism, totalmem } from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import type { Config } from "../../../pr-checks.config.ts";
import { run, type ChangedFile } from "../../lib/git.ts";
import { at, finalize, type CheckResult, type Finding } from "../../lib/report.ts";
import { locateTs } from "../../lib/locate.ts";
import { diffApiReports } from "./api-report-diff.ts";
import { API_LABEL, type ApiContext } from "./types.ts";

interface TsPackage {
  dir: string; // repo-relative
  name: string;
}

type Reports = Record<string, { report?: string; dts?: string; error?: string }>; // export subpath -> report + rolled-up .d.ts

export async function tsApiCheck(ctx: ApiContext, files: ChangedFile[]): Promise<CheckResult> {
  const title = "API: TypeScript (API Extractor)";
  const cfg = ctx.config.api;
  const pkgs = changedPackages(ctx, files, cfg);
  if (!pkgs.length) return finalize("api-ts", title, [], API_LABEL, { note: "no published TypeScript package sources changed" });

  const findings: Finding[] = [];
  const notes: string[] = [];
  const has = (sha: string, p: TsPackage) => run("git", ["-C", ctx.repo, "cat-file", "-e", `${sha}:${p.dir}/package.json`]).code === 0;
  const inBase = pkgs.filter(p => has(ctx.baseSha, p));
  const inHead = pkgs.filter(p => has(ctx.headSha, p));
  for (const p of pkgs) {
    if (!inHead.includes(p)) findings.push({ severity: "breaking", code: "package-removed", location: p.name, message: "package removed" });
    if (!inBase.includes(p)) notes.push(`${p.name} is new`);
  }
  const both = inBase.filter(p => inHead.includes(p));

  // Base reports from the cache when this base tree was seen before.
  const cache = new BaseCache(ctx);
  const cachedBase = new Map<string, Reports>();
  for (const p of both) {
    const c = cache.get(p);
    if (c) cachedBase.set(p.dir, c);
  }
  const baseTodo = both.filter(p => !cachedBase.has(p.dir));
  if (cachedBase.size) notes.push(`base reports from cache for ${cachedBase.size} package(s)`);

  const none = Promise.resolve({ reports: new Map<string, Reports>() } as SideResult);
  const [baseSide, headSide] = await Promise.all([baseTodo.length ? side(ctx, "base", ctx.baseSha, baseTodo) : none, side(ctx, "head", ctx.headSha, inHead)]);
  for (const [s, r] of [["base", baseSide], ["head", headSide]] as const) {
    if (r.error) findings.push({ severity: "review", code: "build-failed", location: s, message: r.error });
    if (r.note) notes.push(r.note);
  }
  if (baseSide.error || headSide.error) return finalize("api-ts", title, findings, API_LABEL, { note: notes.join("; ") || undefined });
  for (const [dir, r] of baseSide.reports) {
    const p = baseTodo.find(x => x.dir === dir)!;
    // Only complete results are cached: an extractor error may be transient.
    if (!Object.values(r).some(x => x.error)) cache.put(p, r);
  }

  for (const p of both) {
    const rb = cachedBase.get(p.dir) ?? baseSide.reports.get(p.dir) ?? {};
    const rh = headSide.reports.get(p.dir) ?? {};
    for (const [sub, a] of Object.entries(rb)) {
      const loc = `${p.name}${sub === "." ? "" : sub.slice(1)}`;
      const b = rh[sub];
      if (!b) {
        findings.push({ severity: "breaking", code: "entry-point-removed", location: loc, message: `export subpath "${sub}" removed from package.json` });
        continue;
      }
      if (a.error || b.error) {
        findings.push({ severity: "review", code: "api-extractor-failed", location: loc, message: (a.error ?? b.error)!.slice(0, 300) });
        continue;
      }
      const diff = diffApiReports(a.report!, b.report!, loc);
      await compatCheck(ctx, diff, a.dts, b.dts, headSide.tree ? path.join(headSide.tree, p.dir) : undefined, loc);
      for (const f of diff) {
        // Point at the declaration: in base for removed exports, in head otherwise.
        const name = f.location.split("#")[1];
        const s = f.code === "export-removed" ? "base" : "head";
        const pos = name ? locateTs(ctx.repo, s === "base" ? ctx.baseSha : ctx.headSha, p.dir, name) : undefined;
        findings.push(at(f, pos, s));
      }
    }
    for (const sub of Object.keys(rh)) {
      if (!rb[sub]) findings.push({ severity: "info", code: "entry-point-added", location: `${p.name}${sub.slice(1)}`, message: `new export subpath "${sub}"` });
    }
  }
  notes.unshift(`packages: ${pkgs.map(p => p.name).join(", ")}`);
  return finalize("api-ts", title, findings, API_LABEL, { note: notes.join("; ") });
}

interface SideResult {
  reports: Map<string, Reports>;
  tree?: string;
  error?: string;
  note?: string;
}

/** Check out one side, produce declarations, run API Extractor for every package. */
async function side(ctx: ApiContext, name: "base" | "head", sha: string, pkgs: TsPackage[]): Promise<SideResult> {
  const tree = ctx.trees.checkout(name, sha);
  const reports = new Map<string, Reports>();
  const prep = await prepare(ctx, tree, pkgs, name);
  if (prep.error) return { reports, error: prep.error };
  await Promise.all(
    pkgs.map(async p => {
      const abs = path.join(tree, p.dir);
      reports.set(p.dir, await apiReports(ctx, abs, entries(abs), name));
    }),
  );
  return { reports, tree, note: prep.note };
}

/**
 * The text diff calls every changed signature breaking. Ask the compiler
 * (scripts/api-compat.ts) whether code written against the old declarations
 * still compiles against the new ones; if so the change is compatible
 * (optional parameter added, type widened, compatible type renamed, …).
 * Without rolled-up declarations the text verdict stays.
 */
async function compatCheck(ctx: ApiContext, findings: Finding[], oldDts: string | undefined, newDts: string | undefined, pkgDir: string | undefined, loc: string) {
  // Off by default: the label should flag every signature change. PR_CHECKS_TS_COMPAT=1 turns it on.
  if (process.env.PR_CHECKS_TS_COMPAT !== "1") return;
  const changed = findings.filter(f => f.code === "signature-changed");
  if (!changed.length || !oldDts || !newDts || !pkgDir) return;
  const names = [...new Set(changed.map(f => f.location.split("#")[1]).filter(Boolean))];
  const job = path.join(ctx.workDir, `compat-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  mkdirSync(ctx.workDir, { recursive: true });
  writeFileSync(job, JSON.stringify({ dir: pkgDir, old: oldDts, new: newDts, names }));
  const t = Date.now();
  const r = await runAsync(path.join(ctx.toolRoot, "node_modules", ".bin", "tsx"), [path.join(ctx.toolRoot, "scripts", "api-compat.ts"), job], { cwd: ctx.toolRoot });
  rmSync(job, { force: true });
  let verdicts: Record<string, { ok?: boolean; error?: string; unknown?: string }>;
  try {
    verdicts = JSON.parse(r.stdout);
  } catch {
    ctx.log(`  [api-ts] compat ${loc}: failed (${tail(r)})`);
    return;
  }
  let compatible = 0;
  for (const f of changed) {
    const v = verdicts[f.location.split("#")[1]];
    if (v?.ok === true) {
      f.severity = "info";
      f.code = "signature-changed-compatible";
      f.message += " (compatible: code written against the old version still compiles)";
      compatible++;
    } else if (v?.ok === false && v.error) {
      f.message += `. Compiler: ${v.error}`;
    } else if (v?.unknown) {
      ctx.log(`  [api-ts] compat ${f.location}: no verdict (${v.unknown})`);
    }
  }
  ctx.log(`  [api-ts] compat ${loc}: ${compatible}/${changed.length} changed declarations compatible ${secs(t)}`);
}

/** Packages whose published surface may have changed: src/, package.json or build config touched. */
function changedPackages(ctx: ApiContext, files: ChangedFile[], cfg: Config["api"]): TsPackage[] {
  const ignored = picomatch(cfg.tsIgnore, { dot: true });
  const found = new Map<string, TsPackage>();
  const cache = new Map<string, string | null>();
  for (const f of files) {
    for (const p of [f.path, f.oldPath].filter(Boolean) as string[]) {
      if (!p.startsWith(cfg.tsRoot + "/")) continue;
      const dir = findPackageDir(ctx, p, cache);
      if (!dir || dir === cfg.tsRoot || ignored(dir) || ignored(p)) continue;
      const rel = p.slice(dir.length + 1);
      if (!/^(src\/|package\.json$|tsup\.config\.ts$|tsconfig\.json$)/.test(rel)) continue;
      if (/\.(test|spec)\.tsx?$|\/__tests__\//.test(rel)) continue;
      if (found.has(dir)) continue;
      const name = readPkgName(ctx, dir);
      if (!name || readPkgPrivate(ctx, dir)) continue;
      found.set(dir, { dir, name });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function findPackageDir(ctx: ApiContext, file: string, cache: Map<string, string | null>): string | null {
  const parts = file.split("/");
  for (let i = parts.length - 1; i > 0; i--) {
    const dir = parts.slice(0, i).join("/");
    if (cache.has(dir)) {
      const v = cache.get(dir);
      if (v !== null) return v!;
      continue;
    }
    const has = [ctx.headSha, ctx.baseSha].some(sha => run("git", ["-C", ctx.repo, "cat-file", "-e", `${sha}:${dir}/package.json`]).code === 0);
    cache.set(dir, has ? dir : null);
    if (has) return dir;
  }
  return null;
}

function readPkgJson(ctx: ApiContext, dir: string): any {
  for (const sha of [ctx.headSha, ctx.baseSha]) {
    const r = run("git", ["-C", ctx.repo, "show", `${sha}:${dir}/package.json`]);
    if (r.code === 0) return JSON.parse(r.stdout);
  }
  return undefined;
}
const readPkgName = (ctx: ApiContext, dir: string): string | undefined => readPkgJson(ctx, dir)?.name;
const readPkgPrivate = (ctx: ApiContext, dir: string): boolean => readPkgJson(ctx, dir)?.private === true;

/** Map of export subpath -> absolute CJS .d.ts path (API Extractor wants .d.ts, not .d.mts). */
export function entries(pkgAbs: string): Record<string, string> {
  const pj = JSON.parse(readFileSync(path.join(pkgAbs, "package.json"), "utf8"));
  const out: Record<string, string> = {};
  const pick = (v: any): string | undefined => {
    if (!v) return undefined;
    if (typeof v === "string") return v.endsWith(".d.ts") ? v : undefined;
    return pick(v.require?.types) ?? pick(v.types) ?? pick(v.require) ?? pick(v.import?.types?.replace?.(/\.d\.mts$/, ".d.ts")) ?? undefined;
  };
  if (pj.exports && typeof pj.exports === "object") {
    for (const [sub, v] of Object.entries<any>(pj.exports)) {
      if (sub.includes("*") || sub.endsWith(".json") || sub.endsWith(".css")) continue;
      const t = pick(v);
      if (t) out[sub] = path.join(pkgAbs, t);
    }
  }
  if (!out["."] && typeof pj.types === "string") out["."] = path.join(pkgAbs, pj.types);
  return out;
}

// ------------------------------------------------------------------ declarations

interface WsPackage {
  name: string;
  abs: string;
  pj: any;
}

/** All workspace packages of a tree, by name. */
function workspace(tree: string, tsRoot: string): Map<string, WsPackage> {
  const out = new Map<string, WsPackage>();
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".") || e.name === "dist") continue;
      const d = path.join(dir, e.name);
      const pjf = path.join(d, "package.json");
      if (existsSync(pjf)) {
        try {
          const pj = JSON.parse(readFileSync(pjf, "utf8"));
          if (pj.name) out.set(pj.name, { name: pj.name, abs: d, pj });
        } catch {}
      }
      walk(d, depth + 1);
    }
  };
  walk(path.join(tree, tsRoot, "packages"), 0);
  return out;
}

/** The packages and their workspace dependencies, dependencies first. */
export function closure(ws: Map<string, { name: string; pj: any }>, roots: string[]): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n) || !ws.has(n)) return;
    seen.add(n);
    const pj = ws.get(n)!.pj;
    // devDependencies too: a bundled workspace package (paywall → @x402/avm) is only a dev dependency.
    for (const k of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]) {
      for (const d of Object.keys(pj[k] ?? {})) visit(d);
    }
    order.push(n);
  };
  roots.forEach(visit);
  return order;
}

/**
 * Install, then produce declarations: fast (tsc per package, dependencies
 * first) unless PR_CHECKS_TS_BUILD=full or a package needs the real build.
 */
async function prepare(ctx: ApiContext, tree: string, pkgs: TsPackage[], label: string): Promise<{ error?: string; note?: string }> {
  const tsRoot = path.join(tree, ctx.config.api.tsRoot);
  const pm = pnpmCommand(tsRoot);
  const filters = pkgs.flatMap(p => ["--filter", `${p.name}...`]);
  const env = { ...process.env, CI: "true", TURBO_TELEMETRY_DISABLED: "1" };
  let t = Date.now();
  const inst = await runAsync(pm[0], [...pm.slice(1), "install", "--frozen-lockfile", "--ignore-scripts", ...filters], { cwd: tsRoot, env });
  ctx.log(`  [api-ts] ${label}: install ${secs(t)}`);
  if (inst.code !== 0) return { error: `pnpm install failed: ${tail(inst)}` };

  const full = async (why: string) => {
    t = Date.now();
    const build = await runAsync(pm[0], [...pm.slice(1), ...filters, "run", "build"], { cwd: tsRoot, env });
    ctx.log(`  [api-ts] ${label}: full build ${secs(t)} (${why})`);
    return build.code !== 0 ? { error: `build failed: ${tail(build)}` } : { note: `${label}: full build (${why})` };
  };
  if ((process.env.PR_CHECKS_TS_BUILD ?? "fast") === "full") return full("PR_CHECKS_TS_BUILD=full");

  const ws = workspace(tree, ctx.config.api.tsRoot);
  const order = closure(ws, pkgs.map(p => p.name));
  t = Date.now();
  // Each package once its workspace dependencies are emitted; independent
  // ones (the mechanisms, once core is done) in parallel.
  const inOrder = new Set(order);
  const deps = new Map(order.map(n => [n, closure(ws, [n]).filter(d => d !== n && inOrder.has(d))]));
  const done = new Map<string, Promise<string | undefined>>();
  const emit = (n: string): Promise<string | undefined> => {
    if (!done.has(n)) {
      done.set(
        n,
        (async () => {
          for (const d of deps.get(n)!) {
            const e = await emit(d);
            if (e) return e;
          }
          const err = await tscSlot(() => emitDeclarations(ws.get(n)!.abs, tsRoot));
          if (err) return `tsc on ${n}: ${err}`;
          // Dependents resolve this package through the "import" condition too.
          esmTypeStubs(ws.get(n)!.abs);
          return undefined;
        })(),
      );
    }
    return done.get(n)!;
  };
  const errs = await Promise.all(order.map(emit));
  const firstErr = errs.find(Boolean);
  if (firstErr) return full(firstErr);
  // Every entry point of the checked packages must exist, else fall back.
  for (const p of pkgs) {
    const missing = Object.values(entries(path.join(tree, p.dir))).filter(f => !existsSync(f));
    if (missing.length) return full(`fast emit missed ${path.relative(tree, missing[0])}`);
  }
  ctx.log(`  [api-ts] ${label}: declarations (tsc) for ${order.join(", ")} ${secs(t)}`);
  return {};
}

/** Cannot find module (2307, 2792), cannot be named / not portable (2742, 2883, 4xxx), no output (5xxx, 6xxx). */
export const EMIT_CHANGING = /error TS(2307|2792|2742|2883|4\d{3}|5\d{3}|6\d{3}):/;

/**
 * tsc --emitDeclarationOnly from src/ into dist/cjs/, where the packages'
 * `require.types` point (tsup maps src/<entry>.ts to dist/cjs/<entry>.d.ts).
 * Errors that change the emitted types are reported, so the caller falls back
 * to the real build; other type errors are tolerated (see EMIT_CHANGING).
 */
async function emitDeclarations(pkgAbs: string, tsRoot: string): Promise<string | undefined> {
  if (!existsSync(path.join(pkgAbs, "src"))) return "no src/";
  // "type": "module" packages point their .d.ts types at dist/esm (CJS gets .d.cts).
  const outRel = JSON.parse(readFileSync(path.join(pkgAbs, "package.json"), "utf8")).type === "module" ? "dist/esm" : "dist/cjs";
  const cfgFile = path.join(pkgAbs, ".x402-pr-checks.tsconfig.json");
  writeFileSync(
    cfgFile,
    JSON.stringify({
      ...(existsSync(path.join(pkgAbs, "tsconfig.json")) ? { extends: "./tsconfig.json" } : {}),
      compilerOptions: {
        rootDir: "src",
        outDir: outRel,
        declaration: true,
        emitDeclarationOnly: true,
        declarationMap: false,
        sourceMap: false,
        noEmit: false,
        noEmitOnError: false,
        incremental: false,
        composite: false,
        skipLibCheck: true,
        // tsup's d.ts build sees the workspace root's @types (node, …) too.
        typeRoots: [path.join(pkgAbs, "node_modules", "@types"), path.join(tsRoot, "node_modules", "@types")],
      },
      include: ["src"],
      exclude: ["**/*.test.ts", "**/*.spec.ts", "**/__tests__/**"],
    }),
  );
  const tsc = [path.join(pkgAbs, "node_modules", ".bin", "tsc"), path.join(tsRoot, "node_modules", ".bin", "tsc")].find(p => existsSync(p));
  if (!tsc) return "no tsc in node_modules";
  const r = await runAsync(tsc, ["-p", cfgFile, ...(process.env.PR_CHECKS_TSC_NOCHECK === "1" ? ["--noCheck"] : [])], { cwd: pkgAbs });
  const out = path.join(pkgAbs, outRel);
  if (!existsSync(out) || !readdirSync(out).length) return `no output (${tail(r)})`;
  // Errors that change what gets emitted (an unresolved import turns into
  // `any`, an inferred type that cannot be named loses its import) mean the
  // declarations may differ from the real build: fall back to it. Other type
  // errors (e.g. @x402/evm's `Crypto` without the DOM lib) are emitted the
  // same way by tsup and are tolerated.
  const bad = (r.stdout + r.stderr).split("\n").find(l => EMIT_CHANGING.test(l));
  if (bad) return `tsc: ${bad.trim().slice(0, 200)}`;
  if (r.code !== 0 && r.code !== 1 && r.code !== 2) return `tsc exit ${r.code}: ${tail(r)}`;
  // tsup entries whose output name differs from the source file
  // ("x/file-storage": "src/x/fileStorage.ts") get a re-exporting .d.ts.
  for (const [outName, src] of aliasedEntries(pkgAbs)) {
    const from = path.join(out, src.replace(/^src\//, "").replace(/\.tsx?$/, ""));
    const to = path.join(out, `${outName}.d.ts`);
    if (existsSync(to) || !existsSync(`${from}.d.ts`)) continue;
    let rel = path.relative(path.dirname(to), from);
    if (!rel.startsWith(".")) rel = `./${rel}`;
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, `export * from "${rel}";\n`);
  }
  return undefined;
}

/**
 * The fast emit writes only dist/cjs/*.d.ts. A dependent package compiled with
 * moduleResolution "bundler" resolves `@x402/core/types` through the "import"
 * condition (dist/esm/*.d.mts), so each missing ESM types file gets a stub
 * that re-exports the CJS one. Without it the dependent's emit loses the
 * imported types and API Extractor cannot follow them.
 */
export function esmTypeStubs(pkgAbs: string): number {
  const pj = JSON.parse(readFileSync(path.join(pkgAbs, "package.json"), "utf8"));
  let n = 0;
  const visit = (v: any) => {
    if (!v || typeof v !== "object") return;
    const imp = typeof v.import === "object" ? v.import?.types : undefined;
    const req = typeof v.require === "object" ? v.require?.types : undefined;
    if (typeof imp === "string" && typeof req === "string") {
      const to = path.join(pkgAbs, imp);
      const from = path.join(pkgAbs, req).replace(/\.d\.(c|m)?ts$/, "");
      if (!existsSync(to) && existsSync(path.join(pkgAbs, req))) {
        let rel = path.relative(path.dirname(to), from);
        if (!rel.startsWith(".")) rel = `./${rel}`;
        mkdirSync(path.dirname(to), { recursive: true });
        writeFileSync(to, `export * from "${rel}";\n`);
        n++;
      }
    }
    for (const x of Object.values(v)) if (x && typeof x === "object") visit(x);
  };
  visit(pj.exports);
  return n;
}

/** Entries of tsup.config.ts as [output name, source path] where the two differ. */
export function aliasedEntries(pkgAbs: string): [string, string][] {
  const f = path.join(pkgAbs, "tsup.config.ts");
  if (!existsSync(f)) return [];
  const out: [string, string][] = [];
  for (const m of readFileSync(f, "utf8").matchAll(/["']([\w@./-]+)["']\s*:\s*["'](src\/[\w@./-]+\.tsx?)["']/g)) {
    if (`src/${m[1]}` !== m[2].replace(/\.tsx?$/, "")) out.push([m[1], m[2]]);
  }
  return out;
}

function pnpmCommand(tsRoot: string): string[] {
  if (process.env.PR_CHECKS_PNPM) return process.env.PR_CHECKS_PNPM.split(" ");
  let version = "";
  try {
    const pj = JSON.parse(readFileSync(path.join(tsRoot, "package.json"), "utf8"));
    version = String(pj.packageManager ?? "").replace(/^pnpm@/, "").split("+")[0];
  } catch {}
  if (!version) return ["pnpm"];
  // The pnpm on PATH when it is the right version (CI sets it up). Otherwise
  // npx, warmed once here: base and head start installs at the same time,
  // and two npx runs filling the same cache entry corrupt each other.
  if (run("pnpm", ["--version"], { cwd: os.tmpdir() }).stdout.trim() === version) return ["pnpm"];
  const npx = ["npx", "-y", `pnpm@${version}`];
  if (!npxWarm.has(version)) {
    run(npx[0], [...npx.slice(1), "--version"], { cwd: os.tmpdir() });
    npxWarm.add(version);
  }
  return npx;
}
const npxWarm = new Set<string>();

// ------------------------------------------------------------------ API Extractor

/**
 * API Extractor processes running at once, over both sides. Each loads its
 * own TypeScript and can use 0.5-1 GB: unbounded (one per package and side)
 * a 2-core, 7 GB GitHub runner thrashes on a PR that touches every package.
 * PR_CHECKS_TS_JOBS overrides.
 */
const AE_JOBS = Math.max(1, Number(process.env.PR_CHECKS_TS_JOBS) || Math.min(availableParallelism(), Math.floor(totalmem() / 1.5e9)));
// tsc processes at once (both sides share them); each holds a whole program in memory.
let tscRunning = 0;
const tscQueue: (() => void)[] = [];
async function tscSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (tscRunning >= AE_JOBS) await new Promise<void>(r => tscQueue.push(r));
  tscRunning++;
  try {
    return await fn();
  } finally {
    tscRunning--;
    tscQueue.shift()?.();
  }
}
let aeRunning = 0;
const aeQueue: (() => void)[] = [];
async function aeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (aeRunning >= AE_JOBS) await new Promise<void>(r => aeQueue.push(r));
  aeRunning++;
  try {
    return await fn();
  } finally {
    aeRunning--;
    aeQueue.shift()?.();
  }
}

/** One API Extractor process for all entry points of a package. */
async function apiReports(ctx: ApiContext, pkgAbs: string, ents: Record<string, string>, label: string): Promise<Reports> {
  return aeSlot(() => apiReportsNow(ctx, pkgAbs, ents, label));
}

async function apiReportsNow(ctx: ApiContext, pkgAbs: string, ents: Record<string, string>, label: string): Promise<Reports> {
  const out: Reports = {};
  const todo = Object.entries(ents).filter(([sub, dts]) => {
    if (existsSync(dts)) return true;
    out[sub] = { error: `${path.relative(pkgAbs, dts)} not built` };
    return false;
  });
  if (!todo.length) return out;
  const t = Date.now();
  const r = await runAsync(
    path.join(ctx.toolRoot, "node_modules", ".bin", "tsx"),
    [path.join(ctx.toolRoot, "scripts", "api-report.ts"), "--json", pkgAbs, ...todo.map(([, d]) => d)],
    { cwd: ctx.toolRoot },
  );
  ctx.log(`  [api-ts] ${label}: api-extractor ${path.basename(pkgAbs)}, ${todo.length} entry points ${secs(t)}`);
  let res: Reports;
  try {
    res = JSON.parse(r.stdout);
  } catch {
    const err = (r.stderr || `exit ${r.code}`).trim().split("\n").slice(-3).join(" ");
    for (const [sub] of todo) out[sub] = { error: err };
    return out;
  }
  for (const [sub, dts] of todo) out[sub] = res[path.resolve(dts)] ?? { error: "no result" };
  return out;
}

// ------------------------------------------------------------------ base cache

/** Base-side reports, keyed by the git tree of typescript/ at the base commit, the package and the build mode. */
/**
 * Base-side reports, one file per package, keyed by what can change the
 * package's declarations: the git trees of the package and of every workspace
 * package it depends on, the files at the top of `typescript/` (lockfile,
 * shared tsconfig), the build mode, this check's own code and the checker's
 * lockfile. A merge to main
 * that doesn't touch a package keeps its entry valid, so a PR on an older
 * base still hits it, and CI fills the cache on every push to main
 * (warmTsCache).
 */
class BaseCache {
  private dir: string;
  private keys = new Map<string, string | undefined>();
  private common: string | undefined;
  private ws: Map<string, { name: string; dir: string; pj: any; tree: string }> | undefined;
  constructor(private ctx: ApiContext) {
    this.dir = path.join(ctx.toolRoot, ".work", "api-ts-cache");
    const root = ctx.config.api.tsRoot;
    const top = run("git", ["-C", ctx.repo, "ls-tree", `${ctx.baseSha}:${root}`]);
    if (top.code !== 0) return;
    const h = createHash("sha256").update(process.env.PR_CHECKS_TS_BUILD ?? "fast");
    // Top-level files only; packages/ is covered per package below.
    for (const l of top.stdout.split("\n")) if (/^\d+ blob /.test(l)) h.update(l);
    // The lockfile stands for the versions of API Extractor and its TypeScript, which write the reports.
    for (const f of ["scripts/api-report.ts", "src/checks/api/ts.ts", "pnpm-lock.yaml"]) h.update(readFileSync(path.join(ctx.toolRoot, f)));
    this.common = h.digest("hex");
    this.ws = gitWorkspace(ctx.repo, ctx.baseSha, root);
  }
  private key(p: TsPackage): string | undefined {
    if (this.keys.has(p.dir)) return this.keys.get(p.dir);
    let k: string | undefined;
    if (this.common && this.ws) {
      const byName = new Map([...this.ws.values()].map(w => [w.name, w]));
      const deps = closure(byName, [p.name]);
      const h = createHash("sha256").update(this.common).update(p.dir);
      for (const n of deps) h.update(`${n}:${byName.get(n)!.tree}`);
      // A package not in the workspace listing (unusual layout): its own tree only.
      if (!deps.length) h.update(run("git", ["-C", this.ctx.repo, "rev-parse", `${this.ctx.baseSha}:${p.dir}`]).stdout.trim());
      k = h.digest("hex").slice(0, 20);
    }
    this.keys.set(p.dir, k);
    return k;
  }
  private slug(p: TsPackage) {
    return p.dir.replace(/[^A-Za-z0-9]+/g, "_");
  }
  private file(p: TsPackage) {
    const k = this.key(p);
    return k ? path.join(this.dir, `${this.slug(p)}-${k}.json`) : undefined;
  }
  get(p: TsPackage): Reports | undefined {
    const f = this.file(p);
    if (!f || process.env.PR_CHECKS_NO_CACHE || !existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return undefined;
    }
  }
  put(p: TsPackage, r: Reports) {
    const f = this.file(p);
    if (!f) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(f, JSON.stringify(r));
    // Keep the newest few entries per package: PRs on older bases still hit,
    // and the cache doesn't grow with every merge to main.
    const mine = readdirSync(this.dir)
      .filter(e => e.startsWith(this.slug(p) + "-"))
      .map(e => ({ e, t: statSync(path.join(this.dir, e)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { e } of mine.slice(4)) rmSync(path.join(this.dir, e), { force: true });
  }
}

/** Workspace packages at a commit, read from git (no checkout): name, dir, package.json, tree id. */
function gitWorkspace(repo: string, sha: string, tsRoot: string) {
  const out = new Map<string, { name: string; dir: string; pj: any; tree: string }>();
  const ls = run("git", ["-C", repo, "ls-tree", "-r", "--format=%(objectname) %(path)", sha, "--", `${tsRoot}/packages`]);
  if (ls.code !== 0) return undefined;
  const pjs = ls.stdout
    .split("\n")
    .map(l => l.split(" "))
    .filter(([, f]) => f?.endsWith("/package.json") && !f.includes("/node_modules/") && f.split("/").length <= 7);
  if (!pjs.length) return out;
  // Bytes, not a string: sizes in the batch header count bytes.
  const blobs = spawnSync("git", ["-C", repo, "cat-file", "--batch"], { input: pjs.map(([o]) => o).join("\n") + "\n", maxBuffer: 256 * 1024 * 1024 }).stdout;
  let pos = 0;
  for (const [, f] of pjs) {
    const nl = blobs.indexOf(10, pos);
    const size = Number(blobs.subarray(pos, nl).toString().split(" ")[2]);
    const body = blobs.subarray(nl + 1, nl + 1 + size).toString("utf8");
    pos = nl + 1 + size + 1;
    try {
      const pj = JSON.parse(body);
      const dir = path.posix.dirname(f);
      if (pj.name) out.set(dir, { name: pj.name, dir, pj, tree: "" });
    } catch {}
  }
  const trees = run("git", ["-C", repo, "rev-parse", ...[...out.keys()].map(d => `${sha}:${d}`)]).stdout.trim().split("\n");
  [...out.values()].forEach((w, i) => (w.tree = trees[i] ?? ""));
  return out;
}

/**
 * Fill the base cache for every published package at ctx.baseSha (CI runs
 * this on each push to main). Packages already cached are skipped.
 */
export async function warmTsCache(ctx: ApiContext): Promise<{ built: number; cached: number; error?: string }> {
  const cfg = ctx.config.api;
  const ignored = picomatch(cfg.tsIgnore, { dot: true });
  const ws = gitWorkspace(ctx.repo, ctx.baseSha, cfg.tsRoot);
  if (!ws) return { built: 0, cached: 0, error: `no ${cfg.tsRoot}/packages at ${ctx.baseSha}` };
  const has = (dir: string) => run("git", ["-C", ctx.repo, "cat-file", "-e", `${ctx.baseSha}:${dir}/src`]).code === 0;
  const pkgs = [...ws.values()].filter(w => !w.pj.private && !ignored(w.dir) && has(w.dir)).map(w => ({ dir: w.dir, name: w.name }));
  const cache = new BaseCache(ctx);
  const todo = pkgs.filter(p => !cache.get(p));
  ctx.log(`  [api-ts] warm: ${pkgs.length} packages, ${pkgs.length - todo.length} cached, building ${todo.length}`);
  if (!todo.length) return { built: 0, cached: pkgs.length };
  const r = await side(ctx, "base", ctx.baseSha, todo);
  if (r.error) return { built: 0, cached: pkgs.length - todo.length, error: r.error };
  let built = 0;
  for (const p of todo) {
    const rep = r.reports.get(p.dir);
    if (rep && !Object.values(rep).some(x => x.error)) {
      cache.put(p, rep);
      built++;
    }
  }
  return { built, cached: pkgs.length - todo.length };
}

// ------------------------------------------------------------------ helpers

function runAsync(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const c = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    c.stdout.on("data", d => (stdout += d));
    c.stderr.on("data", d => (stderr += d));
    c.on("error", e => resolve({ code: -1, stdout, stderr: String(e) }));
    c.on("close", code => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const secs = (t: number) => `${((Date.now() - t) / 1000).toFixed(1)}s`;

function tail(r: { stdout: string; stderr: string }) {
  return (r.stderr || r.stdout).trim().split("\n").slice(-6).join(" | ").slice(0, 600);
}
