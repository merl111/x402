/**
 * What exists on the base branch, read once per triage run: scheme names,
 * scheme × network specs, extensions, SDK languages, CODEOWNERS rules and the
 * names already in the docs listings. Classification compares PRs and issues
 * against these facts.
 */
import picomatch from "picomatch";
import { git } from "../lib/git.ts";
import { triageConfig as tc } from "../../triage.config.ts";

export interface OwnerRule {
  pattern: string;
  owners: string[];
  match: (p: string) => boolean;
}

export interface RepoFacts {
  sha: string;
  files: Set<string>;
  /** normalized scheme names (exact, upto, batch-settlement, …) */
  schemes: Set<string>;
  /** "exact/svm" style keys from specs/schemes/<s>/scheme_<s>_<net>.md */
  specBindings: Set<string>;
  /** "exact/evm" style keys for SDK implementation dirs (<chain>/<scheme>/ with client/server/facilitator) */
  implBindings: Set<string>;
  /** network slugs seen in scheme specs */
  networks: Set<string>;
  /** normalized extension names (spec files and SDK extension dirs) */
  extensions: Map<string, string[]>;
  /** top-level SDK directories (typescript, go, python, java) */
  sdkLanguages: Set<string>;
  owners: OwnerRule[];
  /** normalized product names already in each listing file */
  listed: Map<string, Set<string>>;
}

export const normScheme = (s: string) => s.toLowerCase().replace(/_/g, "-");
/** Extension names come as offer-receipt, extension-offer-and-receipt, offer_receipt, paymentidentifier … */
export const normExt = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|mdx)$/, "")
    .replace(/^extension[-_]?/, "")
    .replace(/[-_](extension|ext)$/, "")
    .replace(/\band\b/g, "")
    .replace(/[^a-z0-9]/g, "");
export const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(x402|facilitator|sdk|the|labs?|inc|network)\b/g, "")
    .replace(/[^a-z0-9]/g, "");

/** Parse a scheme spec path into scheme and network (network is undefined for the scheme's base spec). */
export function parseSchemeSpec(p: string): { scheme: string; network?: string; misplaced?: boolean } | undefined {
  const m = p.match(/^specs\/schemes\/([^/]+)\/scheme_([^/]+)\.md$/);
  if (!m) return undefined;
  const scheme = normScheme(m[1]);
  const stem = m[2];
  const prefix = m[1].replace(/-/g, "_") + "_";
  if (stem === m[1].replace(/-/g, "_")) return { scheme };
  if (stem.startsWith(prefix)) return { scheme, network: stem.slice(prefix.length) };
  // File named for another scheme than its directory (specs/schemes/exact/scheme_deferred_dhali.md):
  // take the first word as the scheme it names.
  const [first, ...rest] = stem.split("_");
  return { scheme: normScheme(first), network: rest.join("_") || undefined, misplaced: true };
}

/**
 * Split a binding suffix into network and variant. "evm_shielded" is a
 * shielded variant of the EVM binding, "svm_conversation_budget" a variant of
 * SVM; a suffix that names no known network ("txid", "transaction_proof") is
 * flagged as possibly a payment method rather than a network.
 */
export function splitBinding(suffix: string, networks: Set<string>): { network: string; variant?: string; known: boolean } {
  if (networks.has(suffix)) return { network: suffix, known: true };
  const parts = suffix.split("_");
  for (let i = parts.length - 1; i > 0; i--) {
    const net = parts.slice(0, i).join("_");
    if (networks.has(net)) return { network: net, variant: parts.slice(i).join("_"), known: true };
  }
  return { network: suffix, known: false };
}

/** Extension name for a path, when the path belongs to an extension (spec or SDK). */
export function extensionOf(p: string): string | undefined {
  for (const re of tc.extensionPaths) {
    const m = p.match(new RegExp(re));
    if (m && m[1] && !/^(index\.ts|types\.ts|README\.md|__init__\.py|v1|types|test|tests|overview|index|shared|common|utils?)$/.test(m[1]) && !/\.sh$/.test(m[1])) return normExt(m[1]);
  }
  return undefined;
}

/** SDK scheme implementation path → "<scheme>/<chain>" and its directory. */
export function implBinding(p: string): { key: string; dir: string } | undefined {
  const m = p.match(/^((?:typescript\/packages\/mechanisms\/([^/]+)\/src|go\/mechanisms\/([^/]+)|python\/x402\/mechanisms\/([^/]+))\/([a-z][a-z0-9_-]+))\/(?:client|server|facilitator)/);
  if (!m || /^(tests?|internal|shared|utils?|v1)$/.test(m[5])) return undefined;
  return { key: `${normScheme(m[5])}/${m[2] ?? m[3] ?? m[4]}`, dir: m[1] + "/" };
}

/**
 * The extension a normalized name belongs to: itself, or an existing extension
 * it extends ("bazaardiscoveryconformance" belongs to "bazaar").
 */
export function extensionFamily(facts: RepoFacts, name: string): string | undefined {
  if (facts.extensions.has(name)) return name;
  for (const e of facts.extensions.keys()) if (e.length >= 5 && name.startsWith(e)) return e;
  return undefined;
}

/** A binding exists on the base branch as a spec or as an SDK implementation. */
export const hasBinding = (facts: RepoFacts, key: string) => facts.specBindings.has(key) || facts.implBindings.has(key);

export function parseCodeowners(text: string): OwnerRule[] {
  const rules: OwnerRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    let glob = pattern.startsWith("/") ? pattern.slice(1) : `**/${pattern}`;
    if (glob.endsWith("/")) glob += "**";
    const m = picomatch(glob, { dot: true });
    rules.push({ pattern, owners, match: (p: string) => m(p) });
  }
  return rules;
}

/** CODEOWNERS semantics: the last matching rule wins. */
export function ownersOf(rules: OwnerRule[], p: string): string[] {
  for (let i = rules.length - 1; i >= 0; i--) if (rules[i].match(p)) return rules[i].owners;
  return [];
}

/** Markdown table rows → first cell's link text and URL. */
export function tableRows(md: string): { name: string; url?: string; row: string }[] {
  const out: { name: string; url?: string; row: string }[] = [];
  for (const line of md.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|") || /^\|\s*-{2,}/.test(t) || /^\|\s*Name\s*\|/i.test(t)) continue;
    const first = t.split("|")[1]?.trim() ?? "";
    const link = first.match(/^\[([^\]]+)\]\(([^)]+)\)/);
    const name = (link ? link[1] : first).trim();
    if (name) out.push({ name, url: link?.[2], row: t });
  }
  return out;
}

export function loadFacts(repo: string, ref: string): RepoFacts {
  const sha = git(repo, "rev-parse", `${ref}^{commit}`).trim();
  const files = new Set(git(repo, "ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean));
  const facts: RepoFacts = {
    sha,
    files,
    schemes: new Set(),
    specBindings: new Set(),
    implBindings: new Set(),
    networks: new Set(),
    extensions: new Map(),
    sdkLanguages: new Set(),
    owners: [],
    listed: new Map(),
  };
  for (const f of files) {
    const s = parseSchemeSpec(f);
    if (s) {
      facts.schemes.add(s.scheme);
      if (s.network) {
        facts.specBindings.add(`${s.scheme}/${s.network}`);
        facts.networks.add(s.network);
      }
    }
    const impl = implBinding(f);
    if (impl) facts.implBindings.add(impl.key);
    const e = extensionOf(f);
    if (e) facts.extensions.set(e, [...new Set([...(facts.extensions.get(e) ?? []), f.split("/").slice(0, -1).join("/") || f])]);
    const top = f.split("/")[0];
    if (f.includes("/") && tc.sdkLanguageDirs.includes(top)) facts.sdkLanguages.add(top);
  }
  if (files.has(".github/CODEOWNERS")) facts.owners = parseCodeowners(git(repo, "show", `${sha}:.github/CODEOWNERS`));
  for (const [kind, file] of Object.entries(tc.listings)) {
    const names = new Set<string>();
    if (files.has(file)) for (const r of tableRows(git(repo, "show", `${sha}:${file}`))) names.add(normName(r.name));
    facts.listed.set(kind, names);
  }
  return facts;
}
