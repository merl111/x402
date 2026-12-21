/**
 * Triage tags for one PR or one issue. Pure functions: the caller supplies the
 * changed files with their status and the added / removed lines per file, so
 * the rules can be unit-tested without git or GitHub.
 */
import type { Finding } from "../lib/report.ts";
import { triageConfig as tc } from "../../triage.config.ts";
import { chainOf, isShared, type DepChange } from "./deps.ts";
import { extensionFamily, splitBinding, extensionOf, hasBinding, implBinding, normExt, normName, normScheme, ownersOf, parseSchemeSpec, tableRows, type RepoFacts } from "./facts.ts";

export interface FileChange {
  path: string;
  /** git name-status letter: A, M, D, R */
  status: string;
  added: string[];
  removed: string[];
}

export interface PrInput {
  number: number;
  title: string;
  body: string;
  author: string;
  updatedAt: string;
  files: FileChange[];
  /** Runtime dependencies added per SDK manifest (computed by the caller from base / head file contents). */
  deps?: DepChange[];
}

export interface IssueInput {
  number: number;
  title: string;
  body: string;
  author: string;
  updatedAt: string;
  labels: string[];
}

export interface Triage {
  tags: string[];
  findings: Finding[];
  /** Who should look at it, per the core-weekly defaults. */
  route: string[];
  /** Overlap keys: two items sharing a key are about the same thing. */
  keys: string[];
  /** Issue / PR numbers referenced in the text. */
  refs: number[];
  /** Issues this PR says it closes (fixes / closes / resolves #N). */
  closes?: number[];
}

/** Tag descriptions, shown in the report. */
export const TAGS: Record<string, string> = {
  "new-scheme": "brand-new payment scheme: get Erik's opinion",
  "scheme-binding": "spec binding of an existing scheme to a network: core may merge after an AI hardening pass",
  "scheme-variant": "new payment method / flow inside an existing binding (e.g. exact on evm, shielded): core's call, like folding a scheme into exact",
  "spec-update": "changes an existing spec: core's call, breaking → TSC or the area's code owners",
  "core-spec": "changes the core protocol spec or a transport spec",
  extension: "touches an extension (spec or SDK)",
  "new-extension": "adds an extension that does not exist yet: justify maintenance, check overlaps",
  "listing-facilitator": "adds or edits a row in the facilitator list",
  "listing-extension": "adds or edits a row in the third-party extensions list",
  "listing-sdk": "adds or edits a row in the third-party SDKs list",
  "new-sdk": "a new language SDK: needs a code owner, reply thanks + escalate to the TSC",
  codeowners: "changes CODEOWNERS",
  "new-dependency": "adds a runtime dependency to an SDK package",
  "shared-chain-dep": "adds a chain-specific library to a package every user loads (core, extensions, http, mcp)",
  "first-time-contributor": "author has no commit on the default branch yet",
  "docs-only": "only docs / Markdown outside specs",
  stale: "no update for a long time",
  overlap: "shares a topic with another open PR or issue (see the overlap groups)",
  "issue-bug": "bug report",
  "scheme-proposal": "proposes a scheme or a scheme binding",
  "extension-proposal": "proposes an extension",
  "spec-question": "question or gap in a spec",
  "flow-proposal": "proposes an asset transfer method / payment flow inside an existing scheme: core's call",
  facilitator: "about a facilitator",
  "sdk-request": "asks for an SDK in another language",
  automated: "opened by a bot",
  showcase: "showcase, field report or service offer: likely not actionable",
  "has-open-pr": "an open PR says it closes this issue",
};

const STOP = new Set(
  ("a an the and or of for to in on with by from at as is are be this that it its into via vs not no add adds added adding feat fix docs doc spec specs " +
    "x402 scheme schemes support supports implement implementation proposal feature bug update new chore refactor typescript ts go python py sdk " +
    "should when can cannot does do one two all every when only after before more less than use using").split(" "),
);

export function contentWords(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/`/g, " ")
      .split(/[^a-z0-9.+-]+/)
      .map(w => w.replace(/^[-.]+|[-.]+$/g, ""))
      .filter(w => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)),
  );
}

export function closesIn(text: string): number[] {
  return [...new Set([...text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:https:\/\/github\.com\/x402-foundation\/x402\/issues\/|#)(\d{2,5})\b/gi)].map(m => Number(m[1])))];
}

/** Topic words in a title, hyphenated names split too (delivery-receipt → delivery, receipt). */
export function topicsOf(title: string): string[] {
  const w = new Set<string>();
  for (const x of contentWords(title)) for (const y of [x, ...x.split("-")]) w.add(y.replace(/s$/, ""));
  return tc.topicWords.filter(t => w.has(t) || w.has(t.replace(/s$/, "")));
}

export function refsIn(text: string, self: number): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?:^|[\s(,])#(\d{2,5})\b|x402-foundation\/x402\/(?:issues|pull)\/(\d{2,5})/g)) {
    const n = Number(m[1] ?? m[2]);
    if (n !== self) out.add(n);
  }
  return [...out];
}

const anyRe = (ws: string[]) => new RegExp(ws.join("|"), "i");
const daysSince = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / 864e5;

/** Facilitator form basics from free text: free? API key? account? */
export function facilitatorBasics(text: string): { free?: boolean; apiKey?: boolean; account?: boolean } {
  const b = tc.facilitatorBasics;
  const r: { free?: boolean; apiKey?: boolean; account?: boolean } = {};
  if (anyRe(b.free).test(text)) r.free = true;
  else if (anyRe(b.paid).test(text)) r.free = false;
  if (anyRe(b.noKey).test(text)) r.apiKey = false;
  else if (anyRe(b.key).test(text)) r.apiKey = true;
  if (/no account|no sign[- ]?up|without an? account/i.test(text)) r.account = false;
  else if (anyRe(b.account).test(text)) r.account = true;
  return r;
}

export function classifyPr(pr: PrInput, facts: RepoFacts, contributors: Set<string>, now = new Date()): Triage {
  const tags = new Set<string>();
  const findings: Finding[] = [];
  const keys = new Set<string>();
  const route = new Set<string>();
  const add = (f: Finding) => findings.push(f);
  const normative = new RegExp(tc.normativePattern);
  const coreSpec = tc.coreSpecs.map(r => new RegExp(r));

  const newSchemes = new Set<string>();
  const knownNets = new Set([...facts.networks, ...tc.networkWords]);
  const schemeText: string[] = [];
  for (const f of pr.files) {
    // ---- schemes and bindings
    const s = parseSchemeSpec(f.path);
    if (s && f.status === "A") {
      if (s.misplaced) add({ severity: "review", code: "spec-name-mismatch", location: f.path, file: f.path, message: `file name names scheme "${s.scheme}" but sits in another scheme's directory` });
      if (!facts.schemes.has(s.scheme)) {
        newSchemes.add(s.scheme);
        schemeText.push(...f.added);
      }
      if (s.network) {
        const b = splitBinding(s.network, knownNets);
        const k = `${s.scheme}/${b.network}`;
        if (b.variant) {
          // A variant of an existing binding: a new payment method / flow, not a new chain.
          tags.add("scheme-variant");
          keys.add(`binding:${k}+${b.variant}`);
          add({ severity: "review", code: "scheme-variant", location: `${k}+${b.variant}`, file: f.path, message: `"${b.variant}" variant of the ${s.scheme} binding on ${b.network} (a payment method or flow, not a new chain)` });
        } else if (facts.schemes.has(s.scheme) && !facts.specBindings.has(k)) {
          keys.add(`binding:${k}`);
          tags.add("scheme-binding");
          const netNew = !facts.networks.has(b.network);
          add({
            severity: "review",
            code: "scheme-binding",
            location: k,
            file: f.path,
            message: `spec binding of "${s.scheme}" to ${b.network}${netNew ? " (no x402 spec for this network yet)" : ""}${b.known ? "" : `; "${b.network}" is not a known network name, check it is a chain and not a payment method`}`,
          });
        } else {
          keys.add(`binding:${k}`);
          if (facts.specBindings.has(k)) add({ severity: "info", code: "binding-moved", location: k, file: f.path, message: `adds ${f.path} although ${k} already has a spec` });
        }
      }
    }
    // SDK scheme implementations: <chain>/<scheme>/ dirs → binding keys (for competing-PR detection)
    const impl = implBinding(f.path);
    if (impl && f.status === "A" && !facts.implBindings.has(impl.key)) {
      keys.add(`binding:${impl.key}`);
      const scheme = impl.key.split("/")[0];
      // A scheme directory in an SDK whose name exists nowhere (spec or SDK) is a brand-new scheme too.
      if (!facts.schemes.has(scheme) && ![...facts.implBindings].some(b => b.startsWith(scheme + "/"))) newSchemes.add(scheme);
    }

    // ---- changes to existing specs
    if (f.path.startsWith("specs/") && /\.md$/.test(f.path) && !/(^|\/)(CONTRIBUTING|README)\.md$|_template\.md$/.test(f.path) && (f.status === "M" || f.status === "D" || f.status === "R")) {
      tags.add("spec-update");
      const isCore = coreSpec.some(r => r.test(f.path));
      if (isCore) tags.add("core-spec");
      const n = [...f.added, ...f.removed].filter(l => normative.test(l)).length;
      const owners = ownersOf(facts.owners, f.path);
      add({
        severity: n > 0 || f.status !== "M" ? "review" : "info",
        code: f.status === "D" ? "spec-removed" : "spec-changed",
        location: f.path,
        file: f.path,
        side: f.status === "D" ? "base" : "head",
        message: `${f.status === "D" ? "removes" : "changes"} an existing spec (+${f.added.length} −${f.removed.length} lines, ${n} normative MUST/SHALL lines changed)${owners.length ? `; owners ${owners.join(" ")}` : ""}`,
      });
      for (const o of owners) if (o !== "@x402-foundation/core") route.add(`code owners ${o} (spec change in their area)`);
    }

    // ---- extensions
    const ext = extensionOf(f.path);
    if (ext) {
      tags.add("extension");
      const fam = extensionFamily(facts, ext);
      // Only a spec or SDK directory makes a new extension; a docs page alone does not.
      if (!fam && f.status === "A" && !f.path.startsWith("docs/")) {
        tags.add("new-extension");
        keys.add(`extension:${ext}`);
      } else keys.add(`extension-touch:${fam ?? ext}`);
    }

    // ---- listings
    for (const [kind, file] of Object.entries(tc.listings)) {
      if (f.path !== file) continue;
      tags.add(`listing-${kind}`);
      const before = new Set(tableRows(f.removed.join("\n")).map(r => normName(r.name)));
      for (const r of tableRows(f.added.join("\n"))) {
        const n = normName(r.name);
        if (before.has(n)) {
          add({ severity: "info", code: "listing-edited", location: r.name, file: f.path, message: `edits the ${kind} row for ${r.name}` });
          continue;
        }
        keys.add(`listing:${kind}:${n}`);
        const dup = facts.listed.get(kind)?.has(n);
        const basics = kind === "facilitator" ? facilitatorBasics(r.row + "\n" + pr.body) : undefined;
        const b = basics
          ? `; free: ${basics.free === undefined ? "?" : basics.free ? "yes" : "no"}, API key: ${basics.apiKey === undefined ? "?" : basics.apiKey ? "needed" : "not needed"}, account: ${basics.account === undefined ? "?" : basics.account ? "needed" : "not needed"}`
          : "";
        add({
          severity: dup ? "review" : "info",
          code: dup ? "listing-duplicate" : "listing-added",
          location: r.name,
          file: f.path,
          message: `${dup ? "is already listed on main" : "new row"}${r.url ? ` → ${r.url}` : ""}${b}`,
        });
      }
      for (const r of tableRows(f.removed.join("\n"))) {
        if (!tableRows(f.added.join("\n")).some(a => normName(a.name) === normName(r.name)))
          add({ severity: "review", code: "listing-removed", location: r.name, file: f.path, side: "base", message: `removes ${r.name} from the ${kind} list` });
      }
    }

    // ---- CODEOWNERS
    if (f.path === ".github/CODEOWNERS") {
      tags.add("codeowners");
      const handles = new Set<string>();
      for (const l of f.added) {
        const line = l.replace(/#.*/, "").trim();
        if (!line) continue;
        const [pattern, ...owners] = line.split(/\s+/);
        for (const o of owners) {
          if (!o.startsWith("@")) continue;
          if (o.includes("/")) {
            const isNew = !facts.owners.some(r => r.owners.includes(o));
            add({
              severity: isNew ? "review" : "info",
              code: isNew ? "owner-team-new" : "owner-team",
              location: o,
              file: f.path,
              message: isNew
                ? `new team ${o} (owns ${pattern}): who is in it? Network owners come from the network itself or are reliable long-term contributors${contributors.has(pr.author.toLowerCase()) ? "" : `; the PR author @${pr.author} has no commit on the default branch yet`}`
                : `${pattern} owned by team ${o}`,
            });
          } else handles.add(o.slice(1));
        }
      }
      for (const h of handles) {
        const known = contributors.has(h.toLowerCase());
        add({
          severity: known ? "info" : "review",
          code: known ? "owner-added" : "owner-first-time",
          location: "@" + h,
          file: f.path,
          message: known ? `adds @${h} as a code owner` : `adds @${h} as a code owner, who has no commit on the default branch (owners must not be first-time contributors)`,
        });
      }
      route.add("core: check the new code owners (network foundation or a reliable long-term contributor)");
    }

    // ---- new SDK language
    const top = f.path.split("/")[0];
    if (f.path.includes("/") && !facts.sdkLanguages.has(top) && tc.knownLanguages.includes(top) && f.status === "A") {
      if (!tags.has("new-sdk")) add({ severity: "review", code: "new-sdk", location: top + "/", message: `new ${top} SDK` });
      tags.add("new-sdk");
      keys.add(`sdk:${top}`);
    }
  }

  for (const d of pr.deps ?? []) {
    if (d.added.every(x => /^@x402\//.test(x) || /^github\.com\/x402-foundation\//.test(x))) continue;
    tags.add("new-dependency");
    const shared = isShared(d.manifest);
    for (const dep of d.added.filter(x => !/^@x402\//.test(x) && !/^github\.com\/x402-foundation\//.test(x))) {
      const name = dep.includes(":") ? dep.split(":")[1] : dep;
      const chain = chainOf(name);
      // pyproject extras ("evm:viem") are opt-in, so only base dependencies count as shared.
      const sharedChain = shared && chain && !dep.includes(":");
      if (sharedChain) tags.add("shared-chain-dep");
      add({
        severity: sharedChain ? "review" : "info",
        code: sharedChain ? "shared-chain-dependency" : "dependency-added",
        location: dep,
        file: d.manifest,
        message: sharedChain ? `adds ${chain} library ${name} to ${d.manifest}, which every SDK user loads` : `adds runtime dependency ${dep}${chain ? ` (${chain})` : ""}`,
      });
    }
  }

  for (const s of newSchemes) {
    tags.add("new-scheme");
    keys.add(`scheme:${s}`);
    // Hint for "is this just a payment flow of exact / upto?"
    const text = schemeText.join("\n").toLowerCase();
    const mentions = (w: string) => (text.match(new RegExp(`\\b${w}\\b`, "g")) ?? []).length;
    const ex = mentions("exact"), up = mentions("upto") + mentions("up-to");
    add({
      severity: "review",
      code: "new-scheme-spec",
      location: s,
      message: `new scheme "${s}"${ex + up ? `; its spec mentions exact ${ex}× and upto ${up}×, check whether it is a payment flow of an existing scheme` : ""}`,
    });
  }

  // topics, for extension / scheme proposals
  if (tags.has("new-extension") || tags.has("new-scheme") || tags.has("extension")) {
    for (const t of topicsOf(pr.title)) keys.add(`topic:${t}`);
  }

  const bot = /^app\/|\[bot\]$|-bot$/i.test(pr.author);
  if (!bot && !contributors.has(pr.author.toLowerCase())) tags.add("first-time-contributor");
  const docsLike = (p: string) => (p.startsWith("docs/") || /(^|\/)README\.md$|\.mdx?$/.test(p)) && !p.startsWith("specs/");
  if (pr.files.length && pr.files.every(f => docsLike(f.path)) && ![...tags].some(t => t.startsWith("listing-"))) tags.add("docs-only");
  if (daysSince(pr.updatedAt, now) > tc.staleDays) tags.add("stale");

  if (tags.has("new-scheme")) route.add("Erik: brand-new scheme");
  if (tags.has("scheme-variant") && !tags.has("new-scheme")) route.add("core: new payment flow of an existing scheme, our call; breaking → TSC / area code owners");
  if (tags.has("scheme-binding") && !tags.has("new-scheme")) route.add("core: binding for a new chain, merge after an AI hardening pass (unsure → Carson, Phil, Erik)");
  if (tags.has("spec-update")) route.add(`core's call on the spec change; breaking → TSC${tags.has("core-spec") ? " (core spec)" : ""}`);
  if (tags.has("new-extension")) route.add("core: new extension, review like a spec; check maintenance cost and overlaps");
  if (tags.has("new-sdk")) route.add("TSC: new SDK needs a code owner; reply thanks + escalated to the TSC");
  if (tags.has("listing-facilitator")) route.add("check /supported and the signers' onchain activity");

  // Same rule-hit for one new team on several lines: keep the first.
  const seenTeam = new Set<string>();
  const out = findings.filter(f => !(f.code === "owner-team-new" || f.code === "owner-team") || (!seenTeam.has(f.location) && seenTeam.add(f.location)));
  return { tags: [...tags].sort(), findings: out, route: [...route], keys: [...keys].sort(), refs: refsIn(pr.body ?? "", pr.number), closes: closesIn((pr.body ?? "") + "\n" + pr.title) };
}

export function classifyIssue(issue: IssueInput, facts: RepoFacts, vocab: { schemes: Set<string>; networks: Set<string> }, now = new Date()): Triage {
  const tags = new Set<string>();
  const keys = new Set<string>();
  const findings: Finding[] = [];
  const t = issue.title;
  const proposal = new RegExp(tc.proposalPattern, "i").test(t);
  for (const k of tc.issueKinds) {
    if (new RegExp(k.title, "i").test(t) || (k.label && issue.labels.includes(k.label))) tags.add(k.tag);
  }
  // A proposal is not a bug report (unless labelled so), and a bug that names a scheme or extension is not a proposal.
  const saysBug = /^\s*\[?bug\b/i.test(t) || issue.labels.includes("bug");
  const saysProposal = /^\s*\[?(feature|proposal|extension proposal|rfc|roadmap|discussion)\b/i.test(t) || /\bpropos(al|e|es|ing)\b/i.test(t);
  // An explicit [Bug] wins; an explicit proposal wins over bug words; otherwise bug words win over "extension" / "add".
  if (!saysBug && (saysProposal || (proposal && !tags.has("issue-bug")))) tags.delete("issue-bug");
  if (!proposal || tags.has("issue-bug")) {
    tags.delete("scheme-proposal");
    tags.delete("extension-proposal");
    tags.delete("flow-proposal");
  }
  // "binding" in an extension proposal ("a receipt binding a settlement …") is not a scheme binding.
  if (tags.has("extension-proposal") && !/\bscheme\b/i.test(t)) tags.delete("scheme-proposal");
  if (tags.has("automated")) for (const x of [...tags]) if (x !== "automated") tags.delete(x);

  // What is it about: schemes, networks, extension names in the title (and backticked names in the body's first lines).
  const head = t + "\n" + (issue.body ?? "").split("\n").slice(0, 6).join("\n");
  const words = contentWords(t);
  const ticks = [...t.matchAll(/`([a-z][a-z0-9_-]{2,40})`/gi)].map(m => m[1].toLowerCase());
  const bodyTicks = [...head.matchAll(/`([a-z][a-z0-9_-]{2,40})`/gi)].map(m => m[1].toLowerCase());
  const schemes = [...vocab.schemes].filter(s => words.has(s) || bodyTicks.includes(s));
  const nets = [...vocab.networks].filter(n => words.has(n));
  if (tags.has("scheme-proposal")) {
    // Only bindings that do not exist yet: "exact on evm" in an issue title is a bug report, not a proposal.
    for (const s of schemes) for (const n of nets) if (!hasBinding(facts, `${s}/${n}`)) keys.add(`binding:${s}/${n}`);
    for (const x of ticks) if (!facts.schemes.has(normScheme(x)) && /scheme/i.test(t)) {
      keys.add(`scheme:${normScheme(x)}`);
      findings.push({ severity: "review", code: "new-scheme-idea", location: x, message: `proposes scheme "${x}", which does not exist yet` });
    }
  }
  if (tags.has("extension-proposal")) {
    for (const x of ticks) {
      const e = normExt(x);
      if (!facts.extensions.has(e)) keys.add(`extension:${e}`);
      findings.push({ severity: "info", code: facts.extensions.has(e) ? "extension-exists" : "extension-idea", location: x, message: facts.extensions.has(e) ? `extension "${x}" exists already` : `proposes extension "${x}"` });
    }
  }
  if (tags.has("extension-proposal") || tags.has("scheme-proposal")) for (const w of topicsOf(t)) keys.add(`topic:${w}`);
  if (daysSince(issue.updatedAt, now) > tc.staleDays) tags.add("stale");

  const route: string[] = [];
  if (findings.some(f => f.code === "new-scheme-idea")) route.push("Erik: brand-new scheme idea");
  if (tags.has("flow-proposal")) route.push("core: payment flow of an existing scheme, our call; breaking → TSC / area code owners");
  if (tags.has("extension-proposal")) route.push("core: extension idea, check overlaps and maintenance cost");
  if (tags.has("sdk-request")) route.push("TSC: new SDKs need a code owner");
  return { tags: [...tags].sort(), findings, route, keys: [...keys].sort(), refs: refsIn(issue.body ?? "", issue.number) };
}
