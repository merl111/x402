import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
function compat(oldDts: string, newDts: string, names: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "compat-test-"));
  writeFileSync(path.join(dir, "package.json"), "{}");
  const job = path.join(dir, "job.json");
  writeFileSync(job, JSON.stringify({ dir, old: oldDts, new: newDts, names }));
  return JSON.parse(execFileSync(path.join(root, "node_modules", ".bin", "tsx"), [path.join(root, "scripts", "api-compat.ts"), job], { encoding: "utf8" }));
}

describe("api-compat", () => {
  it("accepts compatible changes", () => {
    const r = compat(
      `export declare function f(a: string): number;
export declare class C { private x; m(a: string): void; }
export interface I { a: string; }
export type T<X> = { v: X };`,
      `export declare function f(a: string, b?: number): 1;
export declare class C { private y; protected z: number; m(a: string | number, b?: boolean): void; }
export interface I { a: string; b?: number; }
type Inner<X> = { v: X };
export type T<X, Y = string> = Inner<X>;`,
      ["f", "C", "I", "T"],
    );
    expect(r).toEqual({ f: { ok: true }, C: { ok: true }, I: { ok: true }, T: { ok: true } });
  });
  it("rejects breaking changes", () => {
    const r = compat(
      `export declare function f(a: string): number;
export declare function g(a: number): void;
export declare class C { m(): void; n(): void; }
export interface I { a: string; }
export interface J { a: string; }`,
      `export declare function f(a: string, b: number): number;
export declare function g(a: 2): void;
export declare class C { m(): void; }
export interface I { a: string; b: number; }
export interface J { a: string | null; }`,
      ["f", "g", "C", "I", "J", "gone"],
    );
    for (const k of ["f", "g", "C", "I", "J"]) expect(r[k].ok, k).toBe(false);
    expect(r.gone.unknown).toBeDefined();
  });
});
