import { describe, expect, it } from "vitest";
import { docsOnlyPlan, isDocsOnly } from "../src/lib/docs-only.ts";
import { toMarkdown } from "../src/lib/report.ts";

const f = (path: string, oldPath?: string) => ({ status: oldPath ? "R" : "M", path, oldPath }) as any;

describe("docs-only detector", () => {
  it("is true when every changed file is Markdown or MDX", () => {
    expect(isDocsOnly([f("README.md"), f("docs/core-concepts/facilitator.mdx"), f("specs/schemes/exact/scheme_exact_evm.MD")])).toBe(true);
  });
  it("is false when any code, config or image file changes", () => {
    expect(isDocsOnly([f("README.md"), f("typescript/packages/core/src/index.ts")])).toBe(false);
    expect(isDocsOnly([f("docs/docs.json")])).toBe(false);
    expect(isDocsOnly([f("docs/images/flow.png")])).toBe(false);
  });
  it("looks at both names of a rename", () => {
    expect(isDocsOnly([f("docs/notes.md", "scripts/notes.ts")])).toBe(false);
    expect(isDocsOnly([f("docs/new.mdx", "docs/old.md")])).toBe(true);
  });
  it("is false for an empty change", () => {
    expect(isDocsOnly([])).toBe(false);
  });
  it("skips only the API checks on a Markdown-only PR", () => {
    for (const files of [[f("docs/guide.mdx"), f("README.md")], [f("specs/schemes/exact/scheme_exact_foo.md")]]) {
      const p = docsOnlyPlan(files, ["wire", "api", "signing", "inventory"]);
      expect(p.run).toEqual(["wire", "signing", "inventory"]);
      expect(p.skipped).toEqual(["api"]);
    }
    expect(docsOnlyPlan([f("a.md")], ["api-ts", "wire"]).skipped).toEqual(["api-ts"]);
  });
  it("changes nothing for a code PR or when only spec checks were asked for", () => {
    expect(docsOnlyPlan([f("go/x.go"), f("a.md")], ["api"]).run).toEqual(["api"]);
    expect(docsOnlyPlan([f("specs/x.md")], ["inventory", "signing"]).reason).toBeUndefined();
  });
  it("renders a report where every requested check was skipped without a table", () => {
    const md = toMarkdown({ base: "a", head: "b", baseSha: "1".repeat(40), headSha: "2".repeat(40), changedFiles: 1, labels: [], results: [], skipped: "only Markdown/MDX files changed (1)" });
    expect(md).toContain("**Checks skipped:**");
    expect(md).not.toContain("| Check |");
  });
});

import { closure } from "../src/checks/api/ts.ts";

describe("TS workspace closure", () => {
  it("orders workspace dependencies first and ignores outside packages", () => {
    const ws = new Map<string, any>([
      ["@x402/core", { name: "@x402/core", pj: { dependencies: { zod: "^4" } } }],
      ["@x402/evm", { name: "@x402/evm", pj: { dependencies: { "@x402/core": "workspace:*", viem: "^2" } } }],
      ["@x402/express", { name: "@x402/express", pj: { peerDependencies: { "@x402/core": "workspace:*" }, dependencies: { "@x402/evm": "workspace:*" } } }],
    ]);
    expect(closure(ws, ["@x402/express"])).toEqual(["@x402/core", "@x402/evm", "@x402/express"]);
    expect(closure(ws, ["@x402/core"])).toEqual(["@x402/core"]);
  });
});

import { mkdtempSync, writeFileSync as wf } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aliasedEntries } from "../src/checks/api/ts.ts";

describe("tsup entry aliases", () => {
  it("returns only entries whose output name differs from the source", () => {
    const d = mkdtempSync(join(tmpdir(), "tsup-"));
    wf(join(d, "tsup.config.ts"), `entry: { index: "src/index.ts", "a/file-storage": "src/a/fileStorage.ts", "v1/index": "src/v1/index.ts" }`);
    expect(aliasedEntries(d)).toEqual([["a/file-storage", "src/a/fileStorage.ts"]]);
  });
});

import { esmTypeStubs } from "../src/checks/api/ts.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

describe("ESM type stubs", () => {
  it("re-exports the CJS declarations where the import condition points to a missing file", () => {
    const d = mkdtempSync(join(tmpdir(), "pkg-"));
    wf(join(d, "package.json"), JSON.stringify({ exports: { "./types": { import: { types: "./dist/esm/types/index.d.mts" }, require: { types: "./dist/cjs/types/index.d.ts" } } } }));
    mkdirSync(join(d, "dist/cjs/types"), { recursive: true });
    wf(join(d, "dist/cjs/types/index.d.ts"), "export type A = 1;\n");
    expect(esmTypeStubs(d)).toBe(1);
    expect(readFileSync(join(d, "dist/esm/types/index.d.mts"), "utf8")).toBe('export * from "../../cjs/types/index";\n');
    expect(esmTypeStubs(d)).toBe(0);
    expect(existsSync(join(d, "dist/esm/types/index.d.mts"))).toBe(true);
  });
});
