import { describe, expect, it } from "vitest";
import { config } from "../pr-checks.config.ts";
import { checkLabels, checkStagePlan, managedCheckLabels, pathLabels, pathRules, rebaseAction, syncPlan, unverifiedComment } from "../src/lib/labels.ts";

const rules = pathRules(config.labels, ["evm", "svm"]);

describe("area labels (actions/labeler rules)", () => {
  it("labels language, SDK and network from paths", () => {
    expect(pathLabels(["typescript/packages/mechanisms/evm/src/index.ts"], rules)).toEqual(["evm", "typescript"]);
    expect(pathLabels(["go/mechanisms/svm/client.go", "go/signers/evm/x.go"], rules)).toEqual(["evm", "go", "svm"]);
  });
  it("labels network specs, docs, CI and the ecosystem site", () => {
    expect(pathLabels(["specs/schemes/exact/scheme_exact_svm.md"], rules)).toEqual(["specs", "svm"]);
    expect(pathLabels([".github/workflows/x.yml"], rules)).toEqual(["ci"]);
    expect(pathLabels(["typescript/site/public/logos/foo.png"], rules)).toEqual(["website"]);
    expect(pathLabels(["docs/guide.mdx"], rules)).toEqual(["docs"]);
  });
  it("labels Java as java, not legacy", () => {
    expect(pathLabels(["java/src/main/java/X.java"], rules)).toEqual(["java"]);
  });
  it("does not label networks the base branch does not know", () => {
    expect(pathLabels(["typescript/packages/mechanisms/newchain/src/a.ts"], rules)).toEqual(["typescript"]);
  });
});

describe("check labels", () => {
  it("maps known names and drops anything else from the artifact", () => {
    expect(checkLabels(["api-breaking", "touches-signing", "evil", ""], config.labels)).toEqual(["breaking-api", "touches-signing"]);
    expect(checkLabels(["wire-breaking", "api-breaking"], config.labels)).toEqual(["breaking-api", "breaking-wire"]);
  });
  it("merges two names when they map to the same label", () => {
    const cfg = { ...config.labels, checks: { "wire-breaking": "breaking", "api-breaking": "breaking" } };
    expect(checkLabels(["wire-breaking", "api-breaking"], cfg)).toEqual(["breaking"]);
    expect(managedCheckLabels(cfg)).toEqual(["breaking"]);
  });
});

describe("sync", () => {
  it("adds missing labels and removes stale managed ones, leaving others alone", () => {
    expect(syncPlan(["bug", "go", "evm"], ["go", "svm"], ["go", "evm", "svm", "sdk"])).toEqual({ add: ["svm"], remove: ["evm"] });
  });
});

describe("unverified commits comment", () => {
  it("keeps the marker and lists only unverified commits", () => {
    const body = unverifiedComment(config.labels, "alice", [
      { sha: "a".repeat(40), verified: true },
      { sha: "b".repeat(40), verified: false, reason: "unsigned" },
    ]);
    expect(body.startsWith("<!-- verified-commits-required -->")).toBe(true);
    expect(body).toContain("@alice");
    expect(body).toContain("- `bbbbbbb`: unsigned");
    expect(body).not.toContain("aaaaaaa");
  });
});

import { specDrift, specKey } from "../src/checks/wire/index.ts";

describe("spec drift", () => {
  const add = { severity: "info", code: "field-added", location: "evm-types.ExactEvmPayload#/foo", message: "optional field foo added" } as any;
  it("flags an additive wire change when specs/ is untouched", () => {
    const f = specDrift([add], [{ path: "typescript/packages/mechanisms/evm/src/types.ts" }]);
    expect(f?.code).toBe("wire-change-without-spec");
    expect(f?.severity).toBe("review");
  });
  it("is quiet when the PR also changes a spec", () => {
    expect(specDrift([add], [{ path: "go/types.go" }, { path: "specs/schemes/exact/scheme_exact_evm.md" }])).toBeUndefined();
  });
  it("ignores export failures and no-change PRs", () => {
    expect(specDrift([{ ...add, code: "schema-export-failed" }], [{ path: "go/x.go" }])).toBeUndefined();
    expect(specDrift([], [{ path: "go/x.go" }])).toBeUndefined();
  });
  it("does not count a new implementation of a network that already has a spec", () => {
    const added = { severity: "info", code: "schema-added", location: "ts-types.mechanisms/sui/src/types.ts#ExactSuiPayload", file: "typescript/packages/mechanisms/sui/src/types.ts", message: "" } as any;
    expect(specDrift([added], [{ path: "typescript/packages/mechanisms/sui/src/types.ts" }], new Set(["sui"]))).toBeUndefined();
    expect(specDrift([added], [{ path: "typescript/packages/mechanisms/sui/src/types.ts" }], new Set(["evm"]))?.code).toBe("wire-change-without-spec");
    const changed = { ...added, code: "field-added" };
    expect(specDrift([changed], [{ path: "x" }], new Set(["sui"]))?.code).toBe("wire-change-without-spec");
  });
  it("does not count new types of an extension that already has a spec", () => {
    const added = { severity: "info", code: "schema-added", location: "go-types.extensions/offerreceipt.OfferPayload", file: "go/extensions/offerreceipt/types.go", message: "" } as any;
    expect(specDrift([added], [{ path: "go/extensions/offerreceipt/types.go" }], new Set([`ext:${specKey("extension-offer-and-receipt")}`]))).toBeUndefined();
    expect(specDrift([added], [{ path: "go/extensions/offerreceipt/types.go" }], new Set())?.code).toBe("wire-change-without-spec");
  });
  it("maps to the spec-drift PR label", () => {
    expect(checkLabels(["spec-drift"], config.labels)).toEqual(["spec-drift"]);
  });
});

import { isPrivate, notPublic } from "../src/triage/facilitator-probe.ts";

describe("facilitator probe URL filter", () => {
  it("refuses local and private targets", async () => {
    for (const u of ["http://example.com/supported", "https://127.0.0.1/supported", "https://localhost/x", "https://printer.local/x", "https://a.b:8080/x", "https://u:p@example.com/x"]) {
      expect(await notPublic(u)).toBeDefined();
    }
    expect(isPrivate("10.1.2.3")).toBe(true);
    expect(isPrivate("192.168.0.5")).toBe(true);
    expect(isPrivate("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivate("8.8.8.8")).toBe(false);
  });
});

import { labelReasons } from "../src/lib/labels.ts";

describe("labelReasons", () => {
  it("names the files and findings behind each label", () => {
    const rules = { typescript: ["typescript/**"], evm: ["typescript/packages/mechanisms/evm/**"] };
    const report = {
      results: [
        { id: "api-ts", labels: ["api-breaking"], findings: [
          { severity: "breaking", code: "export-removed", location: "@x402/evm#X", message: "type X removed", file: "typescript/packages/mechanisms/evm/src/a.ts", line: 3, side: "base" as const },
          { severity: "info", code: "export-added", location: "@x402/evm#Y", message: "type Y added" },
        ] },
        { id: "signing", labels: [], findings: [{ severity: "info", code: "x", location: "f", message: "m" }] },
      ],
    };
    const r = labelReasons(["typescript/packages/mechanisms/evm/src/a.ts", "README.md"], rules, report, config.labels);
    expect(r.typescript.map(x => x.file)).toEqual(["typescript/packages/mechanisms/evm/src/a.ts"]);
    expect(r.evm).toHaveLength(1);
    expect(r["breaking-api"]).toEqual([{ file: "typescript/packages/mechanisms/evm/src/a.ts", line: 3, side: "base", check: "api-ts", code: "export-removed", text: "@x402/evm#X: type X removed" }]);
    expect(r["touches-signing"]).toBeUndefined();
  });
});

import { needsRebaseComment } from "../src/lib/labels.ts";

describe("needsRebaseComment", () => {
  it("mentions the author and says review waits", () => {
    const c = needsRebaseComment(config.labels, "alice", "main");
    expect(c.startsWith(config.labels.needsRebase.marker)).toBe(true);
    expect(c).toContain("@alice this PR has merge conflicts with `main`");
    expect(c).toContain("Maintainers will not review it");
    expect(needsRebaseComment(config.labels, undefined, "main")).not.toContain("@");
  });
});

describe("check stage", () => {
  const plan = (current: string[], labels: string[], undecided: string[], trusted?: string[]) => checkStagePlan(current, { labels, undecided }, trusted, config.labels);
  it("ignores what the artifact says about the trusted checks", () => {
    expect(plan([], ["new-scheme"], [], ["touches-signing"])).toEqual({ add: ["touches-signing"], remove: [] });
    expect(plan(["touches-signing"], [], ["touches-signing"], [])).toEqual({ add: [], remove: ["touches-signing"] });
  });
  it("leaves the trusted labels alone when those checks did not run", () => {
    expect(plan(["touches-signing", "breaking-api"], [], [], undefined)).toEqual({ add: [], remove: ["breaking-api"] });
  });
  it("keeps a label whose check could not run completely", () => {
    expect(plan(["breaking-api", "breaking-wire"], [], ["api-breaking"], [])).toEqual({ add: [], remove: ["breaking-wire"] });
  });
});

describe("merge-conflict sweep", () => {
  const since = Date.parse("2027-01-10T00:00:00Z");
  const pr = (createdAt: string, mergeable: string, labels: string[] = []) => ({ createdAt, mergeable, labels });
  const act = (p: ReturnType<typeof pr>, all = false) => rebaseAction(p, "needs-rebase", since, all);
  const older = "2026-12-01T00:00:00Z";
  const newer = "2027-01-11T00:00:00Z";
  it("leaves PRs opened before the workflow alone", () => {
    expect(act(pr(older, "CONFLICTING"))).toBe("none");
    expect(act(pr(older, "MERGEABLE", ["needs-rebase"]))).toBe("none");
  });
  it("never comments on them, even with --all-prs", () => {
    expect(act(pr(older, "CONFLICTING"), true)).toBe("label-only");
  });
  it("labels and comments on new PRs, once", () => {
    expect(act(pr(newer, "CONFLICTING"))).toBe("set");
    expect(act(pr(newer, "CONFLICTING", ["needs-rebase"]))).toBe("none");
    expect(act(pr(newer, "MERGEABLE", ["needs-rebase"]))).toBe("clear");
    expect(act(pr(newer, "UNKNOWN"))).toBe("none");
  });
  it("treats every PR as old when the workflow's date is unknown", () => {
    expect(rebaseAction(pr(newer, "CONFLICTING"), "needs-rebase", Infinity, false)).toBe("none");
  });
});
