/**
 * Child process: ask the TypeScript compiler whether changed declarations are
 * compatible for code written against the old version.
 *
 *   tsx scripts/api-compat.ts <job.json>
 *
 * job.json: { dir, old, new, names: string[] }
 *   dir   the head package directory (external imports in the rolled-up
 *         declarations resolve from its node_modules)
 *   old / new   rolled-up .d.ts of one entry point (scripts/api-report.ts)
 *   names       declarations the text diff saw change
 * Prints { "<name>": { ok: true } | { ok: false, error } | { unknown } }.
 *
 * For each name it generates assignments that compile only if old usage
 * still works:
 *   function / const    new value is assignable to the old type (callers:
 *                       new accepts every old argument list, returns what
 *                       old returned)
 *   class               public instance members as above; old constructor
 *                       arguments accepted by the new constructor
 *   interface / type    assignable both ways (we cannot know whether users
 *                       build the value or receive it)
 * Generic declarations are instantiated with `any`. Private members are
 * dropped and `protected` made public first, so classes compare
 * structurally (two copies of a class with privates never match).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// API Extractor's TypeScript (5.x, with the classic compiler API).
const ts: typeof import("typescript") = createRequire(createRequire(import.meta.url).resolve("@microsoft/api-extractor"))("typescript");

type Kind = "value" | "class" | "type" | "enum";
interface Decl {
  kind: Kind;
  typeParams: number;
  ctorParams: boolean;
}
export type Verdict = { ok: true } | { ok: false; error: string } | { unknown: string };

const job = JSON.parse(readFileSync(process.argv[2], "utf8")) as { dir: string; old: string; new: string; names: string[] };

/** Drop private members, make protected public: .d.ts classes then compare structurally. */
function structural(dts: string): string {
  return dts
    .split("\n")
    .filter(l => !/^\s*(private\s|#private;)/.test(l))
    .map(l => l.replace(/^(\s*)protected\s+/, "$1"))
    .join("\n");
}

/** Exported names of a rolled-up module and what they are. */
function exportsOf(dts: string): Map<string, Decl> {
  const sf = ts.createSourceFile("x.d.ts", dts, ts.ScriptTarget.Latest, false);
  const local = new Map<string, Decl>();
  const out = new Map<string, Decl>();
  const exported = (n: ts.Node) => !!(ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export);
  const add = (name: string, d: Decl, isExported: boolean) => {
    if (!local.has(name)) local.set(name, d);
    if (isExported && !out.has(name)) out.set(name, d);
  };
  for (const s of sf.statements) {
    const tp = (n: { typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration> }) => n.typeParameters?.length ?? 0;
    if (ts.isFunctionDeclaration(s) && s.name) add(s.name.text, { kind: "value", typeParams: 0, ctorParams: false }, exported(s));
    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) ts.isIdentifier(d.name) && add(d.name.text, { kind: "value", typeParams: 0, ctorParams: false }, exported(s));
    else if (ts.isClassDeclaration(s) && s.name) add(s.name.text, { kind: "class", typeParams: tp(s), ctorParams: !(ts.getCombinedModifierFlags(s) & ts.ModifierFlags.Abstract) }, exported(s));
    else if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) add(s.name.text, { kind: "type", typeParams: tp(s), ctorParams: false }, exported(s));
    else if (ts.isEnumDeclaration(s)) add(s.name.text, { kind: "enum", typeParams: 0, ctorParams: false }, exported(s));
  }
  // export { a as b }
  for (const s of sf.statements) {
    if (!ts.isExportDeclaration(s) || s.moduleSpecifier || !s.exportClause || !ts.isNamedExports(s.exportClause)) continue;
    for (const e of s.exportClause.elements) {
      const d = local.get((e.propertyName ?? e.name).text);
      if (d && !out.has(e.name.text)) out.set(e.name.text, d);
    }
  }
  return out;
}

const oldExports = exportsOf(job.old);
const newExports = exportsOf(job.new);
const result: Record<string, Verdict> = {};
const blocks: { name: string; from: number; to: number }[] = [];
const lines: string[] = ['import type * as O from "./old.js";', 'import type * as N from "./new.js";', "type Pub<T> = { [K in keyof T]: T[K] };", "declare function v<T>(): T;"];

for (const name of job.names) {
  const a = oldExports.get(name);
  const b = newExports.get(name);
  if (!a || !b) {
    result[name] = { unknown: `not exported from the ${a ? "new" : "old"} declarations` };
    continue;
  }
  if (a.kind !== b.kind) {
    result[name] = a.kind === "value" || b.kind === "value" ? { ok: false, error: `changed from a ${a.kind} to a ${b.kind}` } : { unknown: `${a.kind} → ${b.kind}` };
    if ("unknown" in result[name]) {
      // interface <-> type alias, class -> type: still comparable as types.
    } else continue;
  }
  if (a.kind === "enum" || b.kind === "enum") {
    result[name] = { unknown: "enums are compared by name only" };
    continue;
  }
  delete result[name];
  const args = (n: number) => (n ? `<${Array(n).fill("any").join(", ")}>` : "");
  const id = name.replace(/[^A-Za-z0-9_$]/g, "_");
  const from = lines.length + 1;
  if (a.kind === "value") {
    lines.push(`const v_${id}: typeof O.${name} = v<typeof N.${name}>();`);
  } else if (a.kind === "class" && b.kind === "class") {
    lines.push(`const i_${id}: Pub<O.${name}${args(a.typeParams)}> = v<Pub<N.${name}${args(b.typeParams)}>>();`);
    if (a.ctorParams && b.ctorParams) lines.push(`const c_${id}: ConstructorParameters<typeof N.${name}> = v<ConstructorParameters<typeof O.${name}>>();`);
  } else {
    const o = `O.${name}${args(a.typeParams)}`;
    const n = `N.${name}${args(b.typeParams)}`;
    const wrap = (t: string, k: Kind) => (k === "class" ? `Pub<${t}>` : t);
    lines.push(`const r_${id}: ${wrap(o, a.kind)} = v<${wrap(n, b.kind)}>(); // new value read by old code`);
    lines.push(`const w_${id}: ${wrap(n, b.kind)} = v<${wrap(o, a.kind)}>(); // old value passed to new code`);
  }
  blocks.push({ name, from, to: lines.length });
}

if (blocks.length) {
  // Inside the package, so imports in the declarations resolve from its node_modules.
  const dir = mkdtempSync(path.join(job.dir, ".x402-compat-"));
  try {
    writeFileSync(path.join(dir, "old.d.ts"), structural(job.old));
    writeFileSync(path.join(dir, "new.d.ts"), structural(job.new));
    const check = path.join(dir, "check.ts");
    writeFileSync(check, lines.join("\n") + "\n");
    const program = ts.createProgram([check], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      types: [],
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const diags = ts.getPreEmitDiagnostics(program).filter(d => d.file && path.resolve(d.file.fileName) === path.resolve(check));
    // Errors on the import lines mean the declarations did not load: no verdict.
    const broken = diags.find(d => d.file!.getLineAndCharacterOfPosition(d.start ?? 0).line + 1 <= 4);
    for (const blk of blocks) {
      if (broken) {
        result[blk.name] = { unknown: ts.flattenDiagnosticMessageText(broken.messageText, " ").slice(0, 200) };
        continue;
      }
      const mine = diags.filter(d => {
        const line = d.file!.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
        return line >= blk.from && line <= blk.to;
      });
      result[blk.name] = mine.length ? { ok: false, error: explain(mine[0]) } : { ok: true };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The innermost line of a diagnostic chain, without the O./N. prefixes. */
function explain(d: ts.Diagnostic): string {
  let chain: ts.DiagnosticMessageChain | string = d.messageText;
  const parts: string[] = [];
  while (typeof chain !== "string") {
    parts.push(chain.messageText);
    if (!chain.next?.length) break;
    chain = chain.next[0];
  }
  if (typeof chain === "string") parts.push(chain);
  const msg = parts.slice(-2).join(" ").replace(/\b[ON]\./g, "").replace(/import\("[^"]*"\)\./g, "");
  return msg.length > 300 ? msg.slice(0, 297) + "…" : msg;
}

process.stdout.write(JSON.stringify(result));
