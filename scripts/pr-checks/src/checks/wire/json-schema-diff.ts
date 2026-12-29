/**
 * Compare two JSON Schemas (as produced by z.toJSONSchema) and report changes
 * that matter on the wire.
 *
 * The question asked at every node: can a message that was valid before still
 * be exchanged after this change, in both directions (old sender -> new
 * receiver, and new sender -> old receiver)?
 *
 *  - breaking: something valid before is now rejected, or something receivers
 *    relied on is gone (field removed, new required field, narrower type,
 *    enum value removed, tighter string/number limits, closed object).
 *  - review:   the change only breaks older receivers when the new side uses it
 *    (wider type, new enum value, field made optional, changed regex).
 *  - info:     purely additive (new optional field, new schema export).
 */
import type { Finding, Severity, SourcePos } from "../../lib/report.ts";

/**
 * Exporters may annotate any schema node with "x-source": {file, line} (repo-relative).
 * Findings take the position of the node they are about: the base side for
 * things that were removed, the head side otherwise.
 */
export const SRC = "x-source";
const srcOf = (s: unknown): SourcePos | undefined =>
  s && typeof s === "object" && (s as any)[SRC]?.file ? ((s as any)[SRC] as SourcePos) : undefined;
const REMOVAL = new Set(["field-removed", "variant-removed", "schema-removed", "tuple-changed"]);

type JS = Record<string, any>;

const TYPE_ORDER = ["null", "boolean", "integer", "number", "string", "array", "object"];

export function diffSchemaSets(
  moduleName: string,
  before: Record<string, JS>,
  after: Record<string, JS>,
): Finding[] {
  const findings: Finding[] = [];
  for (const name of Object.keys(before)) {
    if (!(name in after)) {
      findings.push(withSrc({
        severity: "review",
        code: "schema-removed",
        location: `${moduleName}.${name}`,
        message: "exported schema removed (check whether the message type is still used on the wire)",
      }, srcOf(before[name]), "base"));
    }
  }
  for (const name of Object.keys(after)) {
    if (!(name in before)) {
      findings.push(withSrc({ severity: "info", code: "schema-added", location: `${moduleName}.${name}`, message: "new exported schema" }, srcOf(after[name]), "head"));
      continue;
    }
    findings.push(...diffSchema(before[name], after[name], `${moduleName}.${name}`));
  }
  return dedupe(findings);
}

export function diffSchema(before: JS, after: JS, location = "$"): Finding[] {
  const ctx = new Ctx(before, after);
  ctx.node(before, after, location);
  return dedupe(ctx.findings);
}

function withSrc(f: Finding, pos: SourcePos | undefined, side: "base" | "head"): Finding {
  return pos ? { ...f, file: pos.file, line: pos.line, side } : f;
}

class Ctx {
  findings: Finding[] = [];
  /** Nearest annotated source position on each side, for the node being compared. */
  private srcA?: SourcePos;
  private srcB?: SourcePos;
  /** Pairs of nodes being compared right now, to stop at a recursive $ref. */
  private active = new Map<object, Set<object>>();
  constructor(
    private rootA: JS,
    private rootB: JS,
  ) {}

  add(severity: Severity, code: string, location: string, message: string, src?: { a?: unknown; b?: unknown }) {
    const a = srcOf(src?.a) ?? this.srcA;
    const b = srcOf(src?.b) ?? this.srcB;
    const f: Finding = { severity, code, location, message };
    this.findings.push(REMOVAL.has(code) ? withSrc(f, a ?? b, a ? "base" : "head") : withSrc(f, b ?? a, b ? "head" : "base"));
  }

  private deref(s: JS | boolean | undefined, root: JS): JS | boolean | undefined {
    let cur = s;
    for (let i = 0; i < 20 && cur && typeof cur === "object" && typeof cur.$ref === "string"; i++) {
      const ref: string = cur.$ref;
      if (!ref.startsWith("#")) return cur;
      cur = ref
        .slice(1)
        .split("/")
        .filter(Boolean)
        .reduce<any>((o, k) => (o == null ? undefined : o[decodeURIComponent(k.replace(/~1/g, "/").replace(/~0/g, "~"))]), root);
    }
    return cur;
  }

  node(aRaw: JS | boolean | undefined, bRaw: JS | boolean | undefined, loc: string) {
    const prevA = this.srcA;
    const prevB = this.srcB;
    this.srcA = srcOf(aRaw) ?? srcOf(this.deref(aRaw, this.rootA)) ?? prevA;
    this.srcB = srcOf(bRaw) ?? srcOf(this.deref(bRaw, this.rootB)) ?? prevB;
    try {
      this.nodeInner(aRaw, bRaw, loc);
    } finally {
      this.srcA = prevA;
      this.srcB = prevB;
    }
  }

  private nodeInner(aRaw: JS | boolean | undefined, bRaw: JS | boolean | undefined, loc: string) {
    const a = norm(this.deref(aRaw, this.rootA));
    const b = norm(this.deref(bRaw, this.rootB));

    if (a === true && b === true) return;
    if (a === true && b !== true) {
      this.add("breaking", "type-narrowed", loc, "was unconstrained, now constrained");
      return;
    }
    if (a !== true && b === true) {
      this.add("review", "type-widened", loc, "constraints removed, now accepts anything");
      return;
    }
    if (a === false || b === false) return;
    const A = a as JS;
    const B = b as JS;

    // A recursive schema comes back to a pair that is still being compared:
    // what differs there is already reported one level up.
    const partners = this.active.get(A) ?? new Set<object>();
    if (partners.has(B)) return;
    this.active.set(A, partners.add(B));
    try {
      this.compare(A, B, loc);
    } finally {
      partners.delete(B);
    }
  }

  private compare(A: JS, B: JS, loc: string) {
    // Unions (anyOf/oneOf) are compared variant by variant.
    const ua = unionOf(A);
    const ub = unionOf(B);
    if (ua || ub) {
      this.union(ua ?? [A], ub ?? [B], loc);
      return;
    }

    this.types(A, B, loc);
    this.values(A, B, loc);
    this.limits(A, B, loc);
    this.objects(A, B, loc);
    this.arrays(A, B, loc);
  }

  private types(a: JS, b: JS, loc: string) {
    const ta = typeSet(a);
    const tb = typeSet(b);
    if (!ta || !tb) {
      if (!ta && tb) this.add("breaking", "type-narrowed", loc, `type restricted to ${[...tb].join("|")}`);
      if (ta && !tb) this.add("review", "type-widened", loc, `type restriction ${[...ta].join("|")} removed`);
      return;
    }
    // integer ⊂ number
    const covers = (set: Set<string>, t: string) => set.has(t) || (t === "integer" && set.has("number"));
    const lost = [...ta].filter(t => !covers(tb, t));
    const gained = [...tb].filter(t => !covers(ta, t));
    if (lost.length) this.add("breaking", "type-narrowed", loc, `no longer accepts ${lost.join("|")} (was ${fmtTypes(ta)}, now ${fmtTypes(tb)})`);
    if (gained.length) this.add("review", "type-widened", loc, `now also accepts ${gained.join("|")} (was ${fmtTypes(ta)}, now ${fmtTypes(tb)}); older receivers will reject it`);
  }

  private values(a: JS, b: JS, loc: string) {
    const va = valueSet(a);
    const vb = valueSet(b);
    if (!va && !vb) return;
    if (!va && vb) {
      this.add("breaking", "values-restricted", loc, `now limited to ${fmtVals(vb)}`);
      return;
    }
    if (va && !vb) {
      this.add("review", "values-unrestricted", loc, `was limited to ${fmtVals(va)}, now any value`);
      return;
    }
    const lost = [...va!].filter(v => !vb!.has(v));
    const gained = [...vb!].filter(v => !va!.has(v));
    if (lost.length) this.add("breaking", "enum-value-removed", loc, `no longer accepts ${lost.join(", ")}`);
    if (gained.length) this.add("review", "enum-value-added", loc, `now accepts ${gained.join(", ")}; older receivers will reject it`);
  }

  private limits(a: JS, b: JS, loc: string) {
    // [keyword, true if a larger value is stricter]
    const rules: [string, boolean][] = [
      ["minLength", true],
      ["maxLength", false],
      ["minimum", true],
      ["exclusiveMinimum", true],
      ["maximum", false],
      ["exclusiveMaximum", false],
      ["minItems", true],
      ["maxItems", false],
      ["minProperties", true],
      ["maxProperties", false],
      ["multipleOf", true],
    ];
    for (const [k, largerIsStricter] of rules) {
      const x = a[k];
      const y = b[k];
      if (x === y) continue;
      if (typeof x === "number" && typeof y === "number") {
        // multipleOf: stricter if the new value is not a divisor-compatible multiple; approximate as "changed".
        const stricter = k === "multipleOf" ? y % x !== 0 || y > x : largerIsStricter ? y > x : y < x;
        this.add(stricter ? "breaking" : "review", stricter ? "limit-tightened" : "limit-relaxed", loc, `${k} ${x} -> ${y}`);
      } else if (x === undefined) {
        this.add("breaking", "limit-added", loc, `${k} ${y} added`);
      } else if (y === undefined) {
        this.add("review", "limit-removed", loc, `${k} ${x} removed`);
      }
    }
    for (const k of ["pattern", "format", "contentEncoding"]) {
      const x = a[k];
      const y = b[k];
      if (x === y) continue;
      if (x === undefined) this.add("breaking", `${k}-added`, loc, `${k} ${JSON.stringify(y)} added`);
      else if (y === undefined) this.add("review", `${k}-removed`, loc, `${k} ${JSON.stringify(x)} removed`);
      else this.add("breaking", `${k}-changed`, loc, `${k} ${JSON.stringify(x)} -> ${JSON.stringify(y)} (verify it accepts every value the old one did)`);
    }
  }

  private objects(a: JS, b: JS, loc: string) {
    const pa: JS = a.properties ?? {};
    const pb: JS = b.properties ?? {};
    const ra = new Set<string>(a.required ?? []);
    const rb = new Set<string>(b.required ?? []);
    const isObj = (s: JS) => s.properties || s.type === "object" || s.additionalProperties !== undefined;
    if (!isObj(a) && !isObj(b)) return;

    for (const k of Object.keys(pa)) {
      const p = `${loc}.${k}`;
      if (!(k in pb)) {
        if (b.additionalProperties === false) {
          this.add("breaking", "field-removed", p, `field removed and object is closed: old senders' messages are rejected`, { a: pa[k] });
        } else {
          this.add("breaking", "field-removed", p, ra.has(k) ? "required field removed" : "optional field removed", { a: pa[k] });
        }
        continue;
      }
      if (ra.has(k) && !rb.has(k)) this.add("review", "field-now-optional", p, "required -> optional; older receivers expect it present", { a: pa[k], b: pb[k] });
      if (!ra.has(k) && rb.has(k)) this.add("breaking", "field-now-required", p, "optional -> required; old senders may omit it", { a: pa[k], b: pb[k] });
      this.node(pa[k], pb[k], p);
    }
    for (const k of Object.keys(pb)) {
      if (k in pa) continue;
      const p = `${loc}.${k}`;
      if (rb.has(k)) this.add("breaking", "required-field-added", p, "new required field; old senders do not send it", { b: pb[k] });
      else if (a.additionalProperties === false) this.add("review", "field-added", p, "new optional field on a closed object; older receivers reject it when sent", { b: pb[k] });
      else this.add("info", "field-added", p, "new optional field", { b: pb[k] });
    }

    const apA = a.additionalProperties;
    const apB = b.additionalProperties;
    if (apA !== false && apB === false) this.add("breaking", "object-closed", loc, "additionalProperties now false: unknown fields are rejected");
    else if (apA === false && apB !== false && apB !== undefined) this.add("info", "object-opened", loc, "additional properties now allowed");
    else if (apA && apB && typeof apA === "object" && typeof apB === "object") this.node(apA, apB, `${loc}[*]`);
    else if ((apA === undefined || apA === true) && apB && typeof apB === "object") this.node(true, apB, `${loc}[*]`);
  }

  private arrays(a: JS, b: JS, loc: string) {
    // Tuples: `items` is only there when more elements may follow (zod always writes it, pydantic and the TS export do not).
    const ta = Array.isArray(a.prefixItems);
    const tb = Array.isArray(b.prefixItems);
    if (ta !== tb && a.type === "array" && b.type === "array") {
      this.add("breaking", "tuple-changed", loc, ta ? "tuple -> array" : "array -> tuple");
      return;
    }
    if (ta && tb) {
      const xa: JS[] = a.prefixItems;
      const xb: JS[] = b.prefixItems;
      if (xa.length !== xb.length) this.add("breaking", "tuple-changed", loc, `tuple length ${xa.length} -> ${xb.length}`);
      for (let i = 0; i < Math.min(xa.length, xb.length); i++) this.node(xa[i], xb[i], `${loc}[${i}]`);
    }
    if (a.items !== undefined || b.items !== undefined) this.node(a.items ?? true, b.items ?? true, `${loc}[]`);
  }

  private union(va: JS[], vb: JS[], loc: string) {
    // One object on one side, a union of objects on the other: usually a refactor into a
    // discriminated union (e.g. {success: boolean, …} -> {success: true, …} | {success: false, …}).
    // Compare against the variants merged into one object instead of pairing a single variant.
    const objs = (xs: JS[]) => xs.every(x => x && typeof x === "object" && (x.properties || x.type === "object"));
    if (va.length === 1 && vb.length > 1 && objs(va) && objs(vb)) {
      this.node(va[0], mergeObjects(vb), loc);
      return;
    }
    // The reverse (union collapsed into one object) keeps variant pairing, so a dropped variant is named.
    // Pair variants by discriminator signature first, then by structural similarity.
    const used = new Set<number>();
    const pairs: [number, number][] = [];
    const sigA = va.map(v => signature(v));
    const sigB = vb.map(v => signature(v));
    va.forEach((_, i) => {
      const j = sigB.findIndex((s, j) => !used.has(j) && s === sigA[i]);
      if (j >= 0) {
        used.add(j);
        pairs.push([i, j]);
      }
    });
    const unpairedA = va.map((_, i) => i).filter(i => !pairs.some(p => p[0] === i));
    for (const i of unpairedA) {
      let best = -1;
      let bestScore = 0;
      vb.forEach((v, j) => {
        if (used.has(j)) return;
        const s = similarity(va[i], v);
        if (s > bestScore) {
          bestScore = s;
          best = j;
        }
      });
      if (best >= 0 && bestScore >= 0.5) {
        used.add(best);
        pairs.push([i, best]);
      } else {
        this.add("breaking", "variant-removed", loc, `union variant removed: ${describe(va[i])}`, { a: va[i] });
      }
    }
    vb.forEach((v, j) => {
      if (!used.has(j)) this.add("review", "variant-added", loc, `union variant added: ${describe(v)}; older receivers reject it`, { b: v });
    });
    for (const [i, j] of pairs) {
      const tag = signature(va[i]);
      this.node(va[i], vb[j], va.length > 1 || vb.length > 1 ? `${loc}<${tag}>` : loc);
    }
  }
}

// ---------------------------------------------------------------- helpers

/**
 * Merge object variants into one object that accepts what any of them accepts:
 * a property is required only if every variant requires it, and its schema is
 * the union of the variants' schemas (const values collapse into an enum).
 */
export function mergeObjects(variants: JS[]): JS {
  const keys = [...new Set(variants.flatMap(v => Object.keys(v.properties ?? {})))];
  const properties: JS = {};
  for (const k of keys) {
    const ps = variants.map(v => v.properties?.[k]).filter(p => p !== undefined);
    const consts = ps.filter(p => p && typeof p === "object" && p.const !== undefined);
    if (consts.length === ps.length) {
      const vals = [...new Map(consts.map(p => [JSON.stringify(p.const), p.const])).values()];
      const types = [...new Set(consts.map(p => p.type).filter(Boolean))];
      properties[k] = { ...(types.length === 1 ? { type: types[0] } : {}), ...(vals.length === 1 ? { const: vals[0] } : { enum: vals }) };
      // true + false is just boolean
      if (types[0] === "boolean" && vals.length === 2) properties[k] = { type: "boolean" };
    } else {
      const uniq = [...new Map(ps.map(p => [JSON.stringify(p), p])).values()];
      properties[k] = uniq.length === 1 ? uniq[0] : { anyOf: uniq };
    }
  }
  const required = keys.filter(k => variants.every(v => (v.required ?? []).includes(k)));
  const closed = variants.every(v => v.additionalProperties === false);
  const src = variants.map(v => v[SRC]).find(Boolean);
  return { type: "object", properties, ...(required.length ? { required } : {}), ...(closed ? { additionalProperties: false } : {}), ...(src ? { [SRC]: src } : {}) };
}

function norm(s: JS | boolean | undefined): JS | boolean {
  if (s === undefined) return true;
  if (typeof s === "boolean") return s;
  const keys = Object.keys(s).filter(k => !["$schema", "description", "title", "examples", "default", "$id", "$comment", "deprecated", "id", SRC].includes(k));
  if (keys.length === 0) return true;
  // allOf with one member is the same as that member.
  if (Array.isArray(s.allOf) && s.allOf.length === 1 && keys.length === 1) return norm(s.allOf[0]);
  return s;
}

function unionOf(s: JS): JS[] | undefined {
  const u = s.anyOf ?? s.oneOf;
  if (!Array.isArray(u)) return undefined;
  // Flatten nested unions.
  return u.flatMap((v: JS) => (Array.isArray(v?.anyOf ?? v?.oneOf) ? unionOf(v)! : [v]));
}

function typeSet(s: JS): Set<string> | undefined {
  if (s.type === undefined) {
    if (s.const !== undefined) return new Set([jsType(s.const)]);
    if (Array.isArray(s.enum)) return new Set(s.enum.map(jsType));
    if (s.properties) return new Set(["object"]);
    return undefined;
  }
  return new Set(Array.isArray(s.type) ? s.type : [s.type]);
}

function jsType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function valueSet(s: JS): Set<string> | undefined {
  if (s.const !== undefined) return new Set([JSON.stringify(s.const)]);
  if (Array.isArray(s.enum)) return new Set(s.enum.map((v: unknown) => JSON.stringify(v)));
  return undefined;
}

function fmtTypes(s: Set<string>) {
  return [...s].sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b)).join("|");
}
function fmtVals(s: Set<string>) {
  const v = [...s];
  return v.length > 6 ? `${v.slice(0, 6).join(", ")}, …` : v.join(", ");
}

/** A short tag for a union variant: its const-valued fields, else its type. */
function signature(v: JS): string {
  if (!v || typeof v !== "object") return String(v);
  if (v.properties) {
    const consts = Object.entries(v.properties as JS)
      .filter(([, p]) => p && typeof p === "object" && p.const !== undefined)
      .map(([k, p]) => `${k}=${JSON.stringify((p as JS).const)}`)
      .sort();
    if (consts.length) return consts.join(",");
    return `object{${Object.keys(v.properties).sort().slice(0, 4).join(",")}}`;
  }
  if (v.const !== undefined) return `const ${JSON.stringify(v.const)}`;
  const t = typeSet(v);
  return t ? fmtTypes(t) + (v.pattern ? ` /${v.pattern}/` : "") : "any";
}

function similarity(a: JS, b: JS): number {
  const ta = typeSet(a);
  const tb = typeSet(b);
  if (ta && tb && ![...ta].some(t => tb.has(t))) return 0;
  const ka = Object.keys(a.properties ?? {});
  const kb = Object.keys(b.properties ?? {});
  if (!ka.length && !kb.length) return 0.6;
  const inter = ka.filter(k => kb.includes(k)).length;
  return inter / Math.max(ka.length, kb.length);
}

function describe(v: JS): string {
  return signature(v);
}

function dedupe(fs: Finding[]): Finding[] {
  const seen = new Set<string>();
  return fs.filter(f => {
    const k = `${f.severity}|${f.code}|${f.location}|${f.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
