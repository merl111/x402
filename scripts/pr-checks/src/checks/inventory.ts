/**
 * Scheme / mechanism inventory: what payment schemes and chain mechanisms
 * exist at base and at head, and what the PR adds or removes.
 *
 * Labels:
 *   new-scheme     a scheme name that did not exist anywhere before
 *                  (a new specs/schemes/<scheme>/ directory, or a new scheme
 *                  directory in an SDK, e.g. ".../evm/src/<scheme>/")
 *   new-mechanism  a scheme implemented for a chain where it was not before:
 *                  a new chain family package in an SDK (mechanisms/<chain>),
 *                  a new scheme × network spec (scheme_<scheme>_<net>.md), or a
 *                  new <chain>/<scheme> implementation directory in an SDK
 * Removals are reported as breaking (but carry no label of their own; the
 * API check will normally flag them as well).
 */
import { git } from "../lib/git.ts";
import type { CheckResult, Finding } from "../lib/report.ts";

export const NEW_SCHEME = "new-scheme";
export const NEW_MECHANISM = "new-mechanism";

interface Inventory {
  /** scheme names (normalized) from spec dirs and SDK scheme dirs */
  schemes: Map<string, string[]>; // scheme -> where it is seen
  /** scheme × network specs: "exact/svm" -> path */
  specMechanisms: Map<string, string>;
  /** SDK chain families: "typescript:evm" -> path */
  families: Map<string, string>;
  /** SDK scheme implementations: "go:evm/upto" -> path */
  impls: Map<string, string>;
}

const SDK_ROOTS: { sdk: string; root: string }[] = [
  { sdk: "typescript", root: "typescript/packages/mechanisms/" }, // <chain>/src/<scheme>/
  { sdk: "go", root: "go/mechanisms/" }, // <chain>/<scheme>/
  { sdk: "python", root: "python/x402/mechanisms/" }, // <chain>/<scheme>/
];

const ROLE = /^(client|server|facilitator)(\.[a-z]+)?$/i;

export const normScheme = (s: string) => s.toLowerCase().replace(/_/g, "-");

export function inventoryAt(repo: string, sha: string): Inventory {
  const files = git(repo, "ls-tree", "-r", "--name-only", sha, "--", "specs/schemes", ...SDK_ROOTS.map(r => r.root))
    .split("\n")
    .filter(Boolean);
  const inv: Inventory = { schemes: new Map(), specMechanisms: new Map(), families: new Map(), impls: new Map() };
  const seen = (scheme: string, where: string) => {
    const k = normScheme(scheme);
    inv.schemes.set(k, [...(inv.schemes.get(k) ?? []), where]);
  };

  // A directory is a scheme implementation when it holds at least two of client / server / facilitator.
  const roles = new Map<string, Set<string>>(); // dir -> roles
  const dirInfo = new Map<string, { sdk: string; chain: string; scheme: string }>();
  for (const f of files) {
    const spec = f.match(/^specs\/schemes\/([^/]+)\/(.+)$/);
    if (spec) {
      seen(spec[1], `specs/schemes/${spec[1]}/`);
      const m = spec[2].match(/^scheme_(.+)\.md$/);
      const scheme = spec[1].replace(/-/g, "_");
      if (m && m[1].startsWith(scheme + "_")) {
        const net = m[1].slice(scheme.length + 1);
        inv.specMechanisms.set(`${normScheme(spec[1])}/${net}`, f);
      }
      continue;
    }
    for (const { sdk, root } of SDK_ROOTS) {
      if (!f.startsWith(root)) continue;
      const rest = f.slice(root.length).split("/");
      const chain = rest[0];
      if (!chain || rest.length < 2 || chain === "README.md") continue;
      if (sdk === "typescript" && rest[1] !== "package.json" && rest[1] !== "src") continue;
      inv.families.set(`${sdk}:${chain}`, root + chain + "/");
      const schemeIdx = sdk === "typescript" ? 2 : 1;
      const scheme = rest[schemeIdx];
      const child = rest[schemeIdx + 1];
      if (!scheme || !child) continue;
      if (/^(tests?|__tests__|internal|v1|shared|utils?)$/.test(scheme)) continue;
      const roleName = child.replace(/\.(ts|go|py)$/, "");
      if (!ROLE.test(child) && !ROLE.test(roleName)) continue;
      const dir = [root + chain, ...rest.slice(1, schemeIdx + 1)].join("/") + "/";
      const set = roles.get(dir) ?? new Set();
      set.add(roleName.toLowerCase());
      roles.set(dir, set);
      dirInfo.set(dir, { sdk, chain, scheme });
    }
  }
  for (const [dir, set] of roles) {
    if (set.size < 2) continue;
    const { sdk, chain, scheme } = dirInfo.get(dir)!;
    inv.impls.set(`${sdk}:${chain}/${normScheme(scheme)}`, dir);
    seen(scheme, dir);
  }
  return inv;
}

export function inventoryCheck(repo: string, baseSha: string, headSha: string): CheckResult {
  const a = inventoryAt(repo, baseSha);
  const b = inventoryAt(repo, headSha);
  const findings: Finding[] = [];
  const labels = new Set<string>();

  for (const [s, where] of b.schemes) {
    if (!a.schemes.has(s)) {
      labels.add(NEW_SCHEME);
      findings.push({ severity: "review", code: "new-scheme", location: s, message: `new payment scheme "${s}" (${uniq(where).join(", ")})` });
    }
  }
  for (const [s, where] of a.schemes) {
    if (!b.schemes.has(s)) findings.push({ severity: "breaking", code: "scheme-removed", location: s, message: `scheme "${s}" removed (was in ${uniq(where).join(", ")})` });
  }
  for (const [k, p] of b.families) {
    if (!a.families.has(k)) {
      labels.add(NEW_MECHANISM);
      const [sdk, chain] = k.split(":");
      findings.push({ severity: "review", code: "new-chain-family", location: p, message: `new ${chain} mechanism package in the ${sdk} SDK` });
    }
  }
  for (const [k, p] of b.specMechanisms) {
    if (!a.specMechanisms.has(k)) {
      labels.add(NEW_MECHANISM);
      findings.push({ severity: "review", code: "new-scheme-network-spec", location: p, message: `new spec for scheme × network ${k.replace("/", " on ")}` });
    }
  }
  for (const [k, p] of b.impls) {
    if (!a.impls.has(k)) {
      labels.add(NEW_MECHANISM);
      const [sdk, rest] = k.split(":");
      const [chain, scheme] = rest.split("/");
      findings.push({ severity: "review", code: "new-implementation", location: p, message: `${sdk} SDK now implements "${scheme}" on ${chain}` });
    }
  }
  for (const [k, p] of [...a.families, ...a.impls, ...a.specMechanisms]) {
    if (!b.families.has(k) && !b.impls.has(k) && !b.specMechanisms.has(k)) {
      findings.push({ severity: "breaking", code: "mechanism-removed", location: p, message: `${k} removed` });
    }
  }

  // Point each finding at its directory or spec file (the base commit for removals).
  for (const f of findings) {
    const removed = f.severity === "breaking";
    const where = f.code === "new-scheme" ? b.schemes.get(f.location)?.[0] : f.code === "scheme-removed" ? a.schemes.get(f.location)?.[0] : f.location;
    if (where && where.includes("/")) {
      f.file = where.replace(/\/$/, "");
      f.side = removed ? "base" : "head";
    }
  }

  return {
    id: "inventory",
    title: "New schemes / mechanisms",
    status: findings.some(f => f.severity !== "info") ? "flagged" : "ok",
    labels: [...labels].sort(),
    findings,
  };
}

const uniq = (xs: string[]) => [...new Set(xs)].slice(0, 4);
