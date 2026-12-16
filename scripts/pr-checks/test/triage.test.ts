import { describe, expect, it } from "vitest";
import { classifyIssue, classifyPr, closesIn, facilitatorBasics, type FileChange } from "../src/triage/classify.ts";
import { normExt, ownersOf, parseCodeowners, parseSchemeSpec, tableRows, type RepoFacts } from "../src/triage/facts.ts";
import { overlapGroups } from "../src/triage/overlap.ts";
import { probeCandidates, summarizeSupported } from "../src/triage/facilitator-probe.ts";

const owners = parseCodeowners(`
/specs/                                @x402-foundation/core
/specs/schemes/**/scheme_*_evm.md      @x402-foundation/evm
/typescript/packages/mechanisms/evm/   @x402-foundation/evm
`);
const facts: RepoFacts = {
  sha: "base",
  files: new Set(["specs/schemes/exact/scheme_exact.md", "specs/schemes/exact/scheme_exact_evm.md", "specs/extensions/bazaar.md"]),
  schemes: new Set(["exact", "upto"]),
  specBindings: new Set(["exact/evm", "upto/evm"]),
  implBindings: new Set(["exact/evm"]),
  networks: new Set(["evm"]),
  extensions: new Map([["bazaar", ["specs/extensions"]]]),
  sdkLanguages: new Set(["typescript", "go", "python", "java"]),
  owners,
  listed: new Map([["facilitator", new Set(["payai"])], ["extension", new Set()], ["sdk", new Set()]]),
};
const contributors = new Set(["alice"]);
const pr = (files: Partial<FileChange>[], extra: Partial<{ title: string; body: string; author: string }> = {}) =>
  classifyPr(
    { number: 1, title: extra.title ?? "t", body: extra.body ?? "", author: extra.author ?? "alice", updatedAt: new Date().toISOString(), files: files.map(f => ({ status: "A", added: [], removed: [], path: "", ...f })) },
    facts,
    contributors,
  );

describe("triage: facts helpers", () => {
  it("parses scheme spec paths", () => {
    expect(parseSchemeSpec("specs/schemes/exact/scheme_exact_svm.md")).toEqual({ scheme: "exact", network: "svm" });
    expect(parseSchemeSpec("specs/schemes/batch-settlement/scheme_batch_settlement_evm.md")).toEqual({ scheme: "batch-settlement", network: "evm" });
    expect(parseSchemeSpec("specs/schemes/upto/scheme_upto.md")).toEqual({ scheme: "upto" });
  });
  it("CODEOWNERS: last match wins", () => {
    expect(ownersOf(owners, "specs/schemes/exact/scheme_exact_evm.md")).toEqual(["@x402-foundation/evm"]);
    expect(ownersOf(owners, "specs/schemes/exact/scheme_exact_svm.md")).toEqual(["@x402-foundation/core"]);
  });
  it("normalizes extension names across SDKs and specs", () => {
    expect(normExt("extension-offer-and-receipt.md")).toBe(normExt("offer_receipt"));
    expect(normExt("payment-identifier")).toBe(normExt("paymentidentifier"));
  });
  it("reads listing table rows", () => {
    expect(tableRows("| Name | Description |\n| --- | --- |\n| [Foo](https://foo.xyz) | a thing |")).toEqual([{ name: "Foo", url: "https://foo.xyz", row: "| [Foo](https://foo.xyz) | a thing |" }]);
  });
});

describe("triage: PR tags", () => {
  it("brand-new scheme vs binding of an existing scheme", () => {
    const a = pr([{ path: "specs/schemes/escrow/scheme_escrow.md", added: ["Like exact, but held in escrow"] }]);
    expect(a.tags).toContain("new-scheme");
    expect(a.route.join()).toMatch(/Erik/);
    const b = pr([{ path: "specs/schemes/exact/scheme_exact_sui.md" }]);
    expect(b.tags).toEqual(["scheme-binding"]);
    expect(b.keys).toEqual(["binding:exact/sui"]);
    expect(b.route.join()).toMatch(/AI hardening/);
  });
  it("spec update counts normative lines and names the area's owners", () => {
    const t = pr([{ path: "specs/schemes/exact/scheme_exact_evm.md", status: "M", added: ["The facilitator MUST check X."], removed: ["typo"] }]);
    expect(t.tags).toEqual(["spec-update"]);
    expect(t.findings[0].message).toMatch(/1 normative/);
    expect(t.findings[0].message).toMatch(/@x402-foundation\/evm/);
  });
  it("new extension vs change to an existing one", () => {
    expect(pr([{ path: "specs/extensions/delivery-receipt.md" }]).tags).toEqual(["extension", "new-extension"]);
    expect(pr([{ path: "specs/extensions/bazaar.md", status: "M" }]).tags).toEqual(["extension", "spec-update"]);
  });
  it("new SDK language", () => {
    const t = pr([{ path: "rust/src/lib.rs" }, { path: "rust/Cargo.toml" }]);
    expect(t.tags).toContain("new-sdk");
    expect(t.keys).toContain("sdk:rust");
    expect(pr([{ path: "conformance/vectors.json" }]).tags).not.toContain("new-sdk");
  });
  it("facilitator listing: duplicates and form basics", () => {
    const t = pr([{ path: "docs/dev-tools/facilitators.md", status: "M", added: ["| [PayAI](https://payai.network) | again |", "| [Foo Facilitator](https://foo.xyz) | Free, no API key required |"] }]);
    expect(t.tags).toEqual(["listing-facilitator"]);
    expect(t.findings.map(f => f.code)).toEqual(["listing-duplicate", "listing-added"]);
    expect(t.findings[1].message).toMatch(/free: yes, API key: not needed/);
  });
  it("CODEOWNERS: new team and first-time owners", () => {
    const t = pr([{ path: ".github/CODEOWNERS", status: "M", added: ["/typescript/packages/mechanisms/foo/ @x402-foundation/foo @newbie"] }], { author: "newbie" });
    expect(t.tags).toEqual(["codeowners", "first-time-contributor"]);
    expect(t.findings.map(f => f.code)).toEqual(["owner-team-new", "owner-first-time"]);
  });
  it("closing keywords", () => {
    expect(closesIn("Fixes #12, closes https://github.com/x402-foundation/x402/issues/34; see #56")).toEqual([12, 34]);
  });
});

describe("triage: issues", () => {
  const vocab = { schemes: new Set(["exact", "upto"]), networks: new Set(["evm", "stellar", "sui"]) };
  const issue = (title: string, labels: string[] = []) => classifyIssue({ number: 9, title, body: "", author: "x", updatedAt: new Date().toISOString(), labels }, facts, vocab);
  it("binding requests only for bindings that do not exist", () => {
    expect(issue("Proposal: upto scheme on Stellar").keys).toEqual(["binding:upto/stellar"]);
    expect(issue("exact scheme on evm rejects smart accounts").keys).toEqual([]);
  });
  it("extension proposals get keys and topics", () => {
    const t = issue("[Extension proposal]: `delivery-receipt` extension for signed receipts");
    expect(t.tags).toContain("extension-proposal");
    expect(t.keys).toEqual(["extension:deliveryreceipt", "topic:delivery", "topic:receipt"]);
  });
  it("bot issues get only the automated tag", () => {
    expect(issue("SDK drift detected 2026-11-28", ["bug"]).tags).toEqual(["automated"]);
  });
});

describe("triage: overlap", () => {
  it("groups by key and by similar title", () => {
    const g = overlapGroups([
      { kind: "pr", number: 1, title: "spec: upto for Stellar", keys: ["binding:upto/stellar"], refs: [] },
      { kind: "pr", number: 2, title: "docs: define upto on Stellar", keys: ["binding:upto/stellar"], refs: [] },
      { kind: "issue", number: 3, title: "MCP refuse auto-pay when payment objects disagree", keys: [], refs: [] },
      { kind: "pr", number: 4, title: "fix(mcp): refuse auto-pay when payment objects disagree", keys: [], refs: [] },
    ]);
    expect(g.map(x => `${x.kind}:${x.items.map(i => i.number).join(",")}`)).toEqual(["binding:1,2", "similar-title:3,4"]);
  });
});

describe("triage: facilitator probe helpers", () => {
  it("picks /supported candidates and skips docs / code hosts", () => {
    expect(probeCandidates("See https://github.com/foo and `https://facilitator.foo.xyz` and https://docs.foo.xyz")).toEqual([
      "https://facilitator.foo.xyz/supported",
      "https://facilitator.foo.xyz/facilitator/supported",
    ]);
    expect(probeCandidates("GET https://api.bar.io/x402/supported")[0]).toBe("https://api.bar.io/x402/supported");
  });
  it("summarizes a /supported answer", () => {
    const s = summarizeSupported({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], signers: { "eip155:*": ["0xabc"] } });
    expect(s).toMatchObject({ kinds: 1, schemes: ["exact"], networks: ["eip155:8453"], versions: [2], signers: ["0xabc"] });
    expect(summarizeSupported({ hello: 1 })).toBeUndefined();
  });
  it("form basics", () => {
    expect(facilitatorBasics("Settling needs an API key; fee is gas + 25%")).toEqual({ free: false, apiKey: true });
    expect(facilitatorBasics("Free public facilitator, no account required")).toEqual({ free: true, apiKey: false, account: false });
  });
});

describe("triage: dependencies", async () => {
  const { addedDeps } = await import("../src/triage/deps.ts");
  it("package.json runtime deps; chain library in a shared package is review", () => {
    const d = addedDeps("typescript/packages/extensions/package.json", '{"dependencies":{"zod":"^4"}}', '{"dependencies":{"zod":"^4","@solana/kit":"^3"},"devDependencies":{"vitest":"1"}}')!;
    expect(d.added).toEqual(["@solana/kit"]);
    const t = pr([], {});
    expect(t.tags).not.toContain("new-dependency");
    const u = classifyPr({ number: 2, title: "t", body: "", author: "alice", updatedAt: new Date().toISOString(), files: [], deps: [d] }, facts, contributors);
    expect(u.tags).toEqual(["new-dependency", "shared-chain-dep"]);
    const v = classifyPr({ number: 2, title: "t", body: "", author: "alice", updatedAt: new Date().toISOString(), files: [], deps: [{ manifest: "typescript/packages/mechanisms/svm/package.json", added: ["@solana/kit"] }] }, facts, contributors);
    expect(v.tags).toEqual(["new-dependency"]);
  });
  it("go.mod and pyproject (extras are not shared)", () => {
    expect(addedDeps("go/go.mod", "module x\nrequire (\n\ta v1\n)\n", "module x\nrequire (\n\ta v1\n\tgithub.com/stellar/go v1 // indirect\n)\n")!.added).toEqual(["github.com/stellar/go"]);
    const py = addedDeps(
      "python/x402/pyproject.toml",
      '[project]\ndependencies = [\n  "pydantic>=2",\n]\n[project.optional-dependencies]\nevm = ["eth-account>=0.13"]\n',
      '[project]\ndependencies = [\n  "pydantic>=2",\n  "httpx",\n]\n[project.optional-dependencies]\nevm = ["eth-account>=0.13", "web3>=7"]\nsvm = ["solders"]\n',
    )!;
    expect(py.added).toEqual(["evm:web3", "httpx", "svm:solders"]);
  });
});

describe("triage: validation fixes (2026-12-14)", () => {
  it("binding suffixes that are variants or not networks", () => {
    const v = pr([{ path: "specs/schemes/exact/scheme_exact_evm_shielded.md" }]);
    expect(v.tags).toEqual(["scheme-variant"]);
    expect(v.keys).toEqual(["binding:exact/evm+shielded"]);
    const t = pr([{ path: "specs/schemes/exact/scheme_exact_txid.md" }]);
    expect(t.tags).toEqual(["scheme-binding"]);
    expect(t.findings[0].message).toMatch(/not a known network/);
  });
  it("spec file named for another scheme than its directory", () => {
    const t = pr([{ path: "specs/schemes/exact/scheme_deferred_dhali.md" }]);
    expect(t.tags).toContain("new-scheme");
    expect(t.findings.map(f => f.code)).toContain("spec-name-mismatch");
  });
  it("new scheme directory in an SDK", () => {
    expect(pr([{ path: "typescript/packages/mechanisms/evm/src/shielded/client.ts" }]).tags).toContain("new-scheme");
    expect(pr([{ path: "typescript/packages/mechanisms/sui/src/exact/client.ts" }]).tags).not.toContain("new-scheme");
  });
  it("companion files of an existing extension and docs pages are not new extensions", () => {
    expect(pr([{ path: "specs/extensions/bazaar_discovery_conformance.md" }]).tags).toEqual(["extension"]);
    expect(pr([{ path: "docs/extensions/state-channels.mdx" }]).tags).toEqual(["docs-only", "extension"]);
  });
  it("CONTRIBUTING / templates are not spec updates; bots are not first-time contributors", () => {
    expect(pr([{ path: "specs/CONTRIBUTING.md", status: "M" }]).tags).not.toContain("spec-update");
    expect(pr([], { author: "app/mintlify" }).tags).not.toContain("first-time-contributor");
  });
  it("issues: bug reports that name a scheme or extension are not proposals", () => {
    const vocab = { schemes: new Set(["exact"]), networks: new Set(["stellar"]) };
    const i = (title: string) => classifyIssue({ number: 9, title, body: "", author: "x", updatedAt: new Date().toISOString(), labels: [] }, facts, vocab).tags;
    expect(i("exact/stellar: the client scheme cannot pay from a smart account")).toEqual(["issue-bug"]);
    expect(i("@x402/extensions's Ajv-based discovery-extension validation throws on Workers")).toEqual(["issue-bug"]);
    expect(i("Proposal: recovery extension — retry recovery (fail-closed)")).toEqual(["extension-proposal"]);
  });
});
