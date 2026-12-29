/**
 * Child process: export TypeScript interfaces / type aliases that describe
 * wire messages (payloads, requirements, extras, authorizations, …) as JSON
 * Schema, using the TypeScript compiler API directly on the sources.
 *
 *   tsx scripts/ts-types-export.ts <repoRoot> <namePattern> <excludePattern> <glob> [<glob> …]
 *
 * No install or build is needed: imports that do not resolve (viem, @solana/…)
 * become `any`, so a field typed with an external type is compared as "any".
 * Output: {"schemas": {"<file>#<Type>": schema}, "errors": {}}
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
// TypeScript 7 (the native compiler) has no JS API yet, so the 5.x compiler is installed under an alias.
import ts from "typescript-api";

const [root, namePattern, excludePattern, ...globs] = process.argv.slice(2);
if (!root || !globs.length) {
  console.error("usage: ts-types-export.ts <repoRoot> <namePattern> <excludePattern> <glob>…");
  process.exit(2);
}
const nameRe = new RegExp(namePattern);
const excludeRe = excludePattern ? new RegExp(excludePattern) : undefined;
// Globs starting with "!" exclude.
const include = picomatch(globs.filter(g => !g.startsWith("!")), { dot: true });
const exclude = picomatch(globs.filter(g => g.startsWith("!")).map(g => g.slice(1)), { dot: true });
const match = (p: string) => include(p) && !exclude(p);

function walk(dir: string, out: string[]) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(test|spec|d)\.ts$/.test(e.name)) {
      const rel = path.relative(root, p).split(path.sep).join("/");
      if (match(rel)) out.push(p);
    }
  }
}
const files: string[] = [];
walk(path.join(root, "typescript", "packages"), files);

const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  lib: ["lib.es2022.d.ts"],
});
const checker = program.getTypeChecker();

type JS = Record<string, unknown>;

/** Repo-relative source position of a declaration, attached to schema nodes as "x-source". */
function pos(d: ts.Node | undefined): { file: string; line: number } | undefined {
  if (!d) return undefined;
  const sf = d.getSourceFile();
  if (!sf || sf.isDeclarationFile) return undefined;
  const file = path.relative(root, sf.fileName).split(path.sep).join("/");
  if (file.startsWith("..")) return undefined;
  return { file, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1 };
}
function withPos(s: JS, d: ts.Node | undefined): JS {
  const p = pos(d);
  return p ? { ...s, "x-source": p } : s;
}
const schemas: Record<string, JS> = {};
const errors: Record<string, string> = {};

for (const file of files) {
  const sf = program.getSourceFile(file);
  if (!sf) continue;
  const modSym = checker.getSymbolAtLocation(sf);
  if (!modSym) continue;
  const rel = path.relative(root, file).split(path.sep).join("/");
  for (const exp of checker.getExportsOfModule(modSym)) {
    const sym = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
    // Only types declared in this file (re-exports are covered where they are declared).
    const decl = sym.declarations?.[0];
    if (!decl || decl.getSourceFile() !== sf) continue;
    if (!(sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))) continue;
    const name = exp.getName();
    if (!nameRe.test(name) || (excludeRe && excludeRe.test(name))) continue;
    if ((ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) && decl.typeParameters?.length) continue;
    try {
      schemas[`${rel}#${name}`] = withPos(convert(checker.getDeclaredTypeOfSymbol(sym), 0, new Set()), decl);
    } catch (e) {
      errors[`${rel}#${name}`] = e instanceof Error ? e.message : String(e);
    }
  }
}
process.stdout.write(JSON.stringify({ schemas, errors }));

function convert(t: ts.Type, depth: number, stack: Set<ts.Type>): JS {
  if (depth > 8) return {};
  const f = t.flags;
  if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return {};
  if (f & ts.TypeFlags.StringLiteral) return { type: "string", const: (t as ts.StringLiteralType).value };
  if (f & ts.TypeFlags.NumberLiteral) return { type: "number", const: (t as ts.NumberLiteralType).value };
  if (f & ts.TypeFlags.BooleanLiteral) return { type: "boolean", const: checker.typeToString(t) === "true" };
  if (f & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral | ts.TypeFlags.StringMapping)) return { type: "string" };
  if (f & ts.TypeFlags.Number) return { type: "number" };
  if (f & ts.TypeFlags.BigInt || f & ts.TypeFlags.BigIntLiteral) return { type: "string", format: "bigint" };
  if (f & ts.TypeFlags.Boolean) return { type: "boolean" };
  if (f & ts.TypeFlags.Null) return { type: "null" };
  if (f & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return {};
  if (f & ts.TypeFlags.EnumLike) {
    if (t.isUnion()) return { enum: t.types.map(m => (m as ts.LiteralType).value) };
    return {};
  }
  if (t.isUnion()) {
    const members = t.types.filter(m => !(m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
    // true | false
    if (members.length === 2 && members.every(m => m.flags & ts.TypeFlags.BooleanLiteral)) return { type: "boolean" };
    if (members.length && members.every(m => m.flags & ts.TypeFlags.StringLiteral)) {
      return { type: "string", enum: members.map(m => (m as ts.StringLiteralType).value).sort() };
    }
    if (members.length === 1) return convert(members[0], depth, stack);
    return { anyOf: members.map(m => convert(m, depth + 1, stack)) };
  }
  if (t.isIntersection()) {
    // Merge object members of an intersection into one object.
    const parts = t.types.map(m => convert(m, depth + 1, stack));
    const props: JS = {};
    const req = new Set<string>();
    for (const p of parts) {
      Object.assign(props, (p.properties as JS) ?? {});
      for (const r of (p.required as string[]) ?? []) req.add(r);
    }
    return { type: "object", properties: props, ...(req.size ? { required: [...req].sort() } : {}) };
  }
  if (checker.isArrayType(t)) {
    const [el] = checker.getTypeArguments(t as ts.TypeReference);
    return { type: "array", items: el ? convert(el, depth + 1, stack) : {} };
  }
  if (checker.isTupleType(t)) {
    return { type: "array", prefixItems: checker.getTypeArguments(t as ts.TypeReference).map(e => convert(e, depth + 1, stack)) };
  }
  if (f & ts.TypeFlags.Object) {
    if (t.getCallSignatures().length || t.getConstructSignatures().length) return {};
    const sym = t.getSymbol();
    const builtin = sym?.getName();
    if (builtin && ["Date", "Uint8Array", "Buffer", "Map", "Set", "Promise", "RegExp"].includes(builtin)) return {};
    if (stack.has(t)) return {};
    stack.add(t);
    try {
      const props: JS = {};
      const required: string[] = [];
      for (const p of checker.getPropertiesOfType(t)) {
        const d = p.valueDeclaration ?? p.declarations?.[0];
        const pt = d ? checker.getTypeOfSymbolAtLocation(p, d) : checker.getTypeOfSymbol(p);
        if (pt.getCallSignatures().length && !(pt.flags & ts.TypeFlags.Union)) continue; // methods
        props[p.getName()] = withPos(convert(pt, depth + 1, stack), d);
        if (!(p.flags & ts.SymbolFlags.Optional)) required.push(p.getName());
      }
      const s: JS = withPos({ type: "object", properties: props }, sym?.declarations?.[0]);
      if (required.length) s.required = required.sort();
      const idx = checker.getIndexInfoOfType(t, ts.IndexKind.String);
      if (idx) s.additionalProperties = convert(idx.type, depth + 1, stack);
      return s;
    } finally {
      stack.delete(t);
    }
  }
  return {};
}
