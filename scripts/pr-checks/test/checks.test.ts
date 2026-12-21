import { describe, expect, it } from "vitest";
import { z } from "zod";
import { diffSchema } from "../src/checks/wire/json-schema-diff.ts";
import { diffHeaders } from "../src/checks/wire/headers.ts";
import { diffApiReports } from "../src/checks/api/api-report-diff.ts";
import { parseApidiff } from "../src/checks/api/go.ts";
import { scanDiff } from "../src/checks/signing.ts";

const js = (s: z.ZodType) => z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as any;
const codes = (before: z.ZodType, after: z.ZodType) =>
  diffSchema(js(before), js(after)).map(f => `${f.severity}:${f.code}:${f.location}`);

describe("wire: JSON Schema diff", () => {
  const base = z.object({ scheme: z.string(), amount: z.string(), extra: z.record(z.string(), z.unknown()).optional() });

  it("no change, no findings", () => {
    expect(codes(base, base)).toEqual([]);
  });
  it("removed field is breaking", () => {
    expect(codes(base, base.omit({ amount: true }))).toContain("breaking:field-removed:$.amount");
  });
  it("new required field is breaking, new optional field is info", () => {
    expect(codes(base, base.extend({ payTo: z.string() }))).toContain("breaking:required-field-added:$.payTo");
    expect(codes(base, base.extend({ memo: z.string().optional() }))).toContain("info:field-added:$.memo");
  });
  it("optional -> required is breaking, required -> optional is review", () => {
    expect(codes(base, base.extend({ extra: z.record(z.string(), z.unknown()) }))).toContain("breaking:field-now-required:$.extra");
    expect(codes(base, base.extend({ amount: z.string().optional() }))).toContain("review:field-now-optional:$.amount");
  });
  it("narrowed and widened types", () => {
    expect(codes(base, base.extend({ amount: z.literal("1") }))).toContain("breaking:values-restricted:$.amount");
    // zod emits simple unions as a type array: {"type": ["string", "number"]}
    expect(codes(base.extend({ v: z.union([z.string(), z.number()]) }), base.extend({ v: z.string() }))).toContain(
      "breaking:type-narrowed:$.v",
    );
    expect(codes(base.extend({ v: z.string() }), base.extend({ v: z.union([z.string(), z.number()]) }))).toContain(
      "review:type-widened:$.v",
    );
    // object variants stay anyOf
    const o1 = z.object({ kind: z.literal("a") });
    const o2 = z.object({ kind: z.literal("b") });
    expect(codes(base.extend({ v: z.union([o1, o2]) }), base.extend({ v: o1 }))).toContain("breaking:variant-removed:$.v");
  });
  it("enum values", () => {
    const a = base.extend({ s: z.enum(["exact", "upto"]) });
    expect(codes(a, base.extend({ s: z.enum(["exact"]) }))).toContain("breaking:enum-value-removed:$.s");
    expect(codes(a, base.extend({ s: z.enum(["exact", "upto", "batch"]) }))).toContain("review:enum-value-added:$.s");
  });
  it("string limits and patterns", () => {
    expect(codes(base, base.extend({ scheme: z.string().min(3) }))).toContain("breaking:limit-added:$.scheme");
    expect(codes(base, base.extend({ scheme: z.string().regex(/^[a-z]+$/) }))).toContain("breaking:pattern-added:$.scheme");
  });
  it("closing an object is breaking", () => {
    expect(codes(base, base.strict())).toContain("breaking:object-closed:$");
  });
  it("nullable added is review, removed is breaking", () => {
    expect(codes(base, base.extend({ amount: z.string().nullable() }))).toContain("review:type-widened:$.amount");
    expect(codes(base.extend({ amount: z.string().nullable() }), base)).toContain("breaking:type-narrowed:$.amount");
    const obj = z.object({ a: z.string() });
    expect(codes(base.extend({ o: obj }), base.extend({ o: obj.nullable() }))).toContain("review:variant-added:$.o");
  });
  it("discriminated union variants are matched by their const tag", () => {
    const v1 = z.object({ x402Version: z.literal(1), a: z.string() });
    const v2 = z.object({ x402Version: z.literal(2), b: z.string() });
    const before = z.discriminatedUnion("x402Version", [v1, v2]);
    const after = z.discriminatedUnion("x402Version", [v1, v2.extend({ c: z.string() })]);
    expect(codes(before, after)).toEqual(["breaking:required-field-added:$<x402Version=2>.c"]);
    expect(codes(before, z.discriminatedUnion("x402Version", [v2]))).toContain("breaking:variant-removed:$");
  });
});

describe("wire: headers", () => {
  const sets = (o: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, new Map(v.map(n => [n.toLowerCase(), n]))]));
  it("rename is breaking", () => {
    const f = diffHeaders(sets({ go: ["PAYMENT-SIGNATURE", "PAYMENT-REQUIRED"] }), sets({ go: ["PAYMENT-SIG", "PAYMENT-REQUIRED"] }));
    expect(f.map(x => `${x.severity}:${x.code}`)).toEqual(["breaking:header-renamed", "breaking:header-added"]);
  });
  it("case change is info only", () => {
    const f = diffHeaders(sets({ ts: ["X-PAYMENT"] }), sets({ ts: ["X-Payment"] }));
    expect(f.map(x => `${x.severity}:${x.code}`)).toEqual(["info:header-case-changed"]);
  });
  it("header used by an SDK but missing from the spec is review", () => {
    const f = diffHeaders(sets({ spec: ["PAYMENT-REQUIRED"], ts: ["PAYMENT-REQUIRED"] }), sets({ spec: ["PAYMENT-REQUIRED"], ts: ["PAYMENT-REQUIRED", "PAYMENT-QUOTE"] }));
    expect(f.map(x => `${x.severity}:${x.code}`)).toContain("review:header-not-in-spec");
  });
});

describe("api: API Extractor report diff", () => {
  const report = (body: string) => `## API Report\n\n\`\`\`ts\n${body}\n\`\`\`\n`;
  const before = report(`
// @public
export function pay(amount: string): Promise<void>;

// @public
export interface Opts {
    retries: number;
}

// @public
export const VERSION = "1";
`);
  it("removed export, changed signature, optional member", () => {
    const after = report(`
// @public
export function pay(amount: string, to: string): Promise<void>;

// @public
export interface Opts {
    retries: number;
    timeoutMs?: number;
}
`);
    const f = diffApiReports(before, after, "@x402/core").map(x => `${x.severity}:${x.code}:${x.location}`);
    expect(f).toContain("breaking:signature-changed:@x402/core#pay");
    expect(f).toContain("breaking:export-removed:@x402/core#VERSION");
    expect(f).toContain("info:members-added:@x402/core#Opts");
  });
  it("new required interface member is review", () => {
    const after = before.replace("retries: number;", "retries: number;\n    timeoutMs: number;");
    expect(diffApiReports(before, after, "p").map(x => `${x.severity}:${x.code}`)).toEqual(["review:members-added"]);
  });
});

describe("api: apidiff output", () => {
  it("parses sections and downgrades noise", () => {
    const out = `Incompatible changes:
- Foo: removed
- Version: value changed from "1" to "2"
- ./x.T: changed from T to T
Compatible changes:
- Bar: added
`;
    const f = parseApidiff(out, "github.com/x/go/v2").map(x => `${x.severity}:${x.code}:${x.location}`);
    expect(f).toEqual([
      "breaking:incompatible:Foo",
      "info:const-value-changed:Version",
      "review:type-identity-changed:./x.T",
      "info:compatible:Bar",
    ]);
  });
});

describe("signing: diff scan", () => {
  it("finds keywords on changed lines, ignores comments", () => {
    const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const sig = await signer.signTypedData(msg);
+// signTypedData is called elsewhere
+const ok = await verifyTypedData({ address, signature });
`;
    const hits = scanDiff(diff, [/signTypedData/i, /verifyTypedData/i]);
    expect([...hits.get("a.ts")!.terms].sort()).toEqual(["signTypedData", "verifyTypedData"]);
    expect(hits.get("a.ts")!.lines).toBe(2);
  });
});

describe("wire: refactor into a discriminated union", () => {
  it("object -> union of objects with the same overall shape is not breaking", () => {
    const before = z.object({ success: z.boolean(), errorReason: z.string().optional(), tx: z.string() });
    const after = z.union([
      z.object({ success: z.literal(true), tx: z.string() }),
      z.object({ success: z.literal(false), errorReason: z.string(), tx: z.string() }),
    ]);
    expect(codes(before, after).filter(c => c.startsWith("breaking"))).toEqual([]);
  });
  it("still catches a value that no variant accepts any more", () => {
    const before = z.object({ v: z.enum(["1", "2", "3"]) });
    const after = z.union([z.object({ v: z.literal("1") }), z.object({ v: z.literal("2") })]);
    expect(codes(before, after)).toContain("breaking:enum-value-removed:$.v");
  });
});

describe("source positions", () => {
  it("findings carry x-source of the changed node: head for additions, base for removals", () => {
    const src = (line: number) => ({ "x-source": { file: "go/types/v2.go", line } });
    const before = { type: "object", properties: { a: { type: "string", ...src(10) }, gone: { type: "string", ...src(11) } }, required: ["a"], ...src(9) };
    const after = { type: "object", properties: { a: { type: "integer", ...src(20) }, extra: { type: "string", ...src(21) } }, required: ["a", "extra"], ...src(19) };
    const f = diffSchema(before, after).map(x => `${x.code}@${x.file}:${x.line}/${x.side}`);
    expect(f).toContain("field-removed@go/types/v2.go:11/base");
    expect(f).toContain("required-field-added@go/types/v2.go:21/head");
    expect(f).toContain("type-narrowed@go/types/v2.go:20/head");
  });
  it("signing scan records the line of the first matching change", () => {
    const diff = "--- a/x.ts\n+++ b/x.ts\n@@ -5,2 +7,3 @@\n+const a = 1;\n+await signTypedData(m);\n";
    const h = scanDiff(diff, [/signTypedData/]).get("x.ts")!;
    expect(h.first).toEqual({ line: 8, side: "head" });
    expect(h.firstChange).toEqual({ line: 7, side: "head" });
  });
});
