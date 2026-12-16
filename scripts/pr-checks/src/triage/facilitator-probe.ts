/**
 * Opt-in (`--probe`): for a facilitator listing PR, try GET <base>/supported
 * on the URLs given in the added row and the PR body. A facilitator that
 * answers with a `kinds` list is reachable and speaks the SDK's endpoints;
 * the `signers` it reports are what an onchain-activity check would look at.
 * Read-only GETs, no credentials, results cached for a day.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface ProbeResult {
  url: string;
  ok: boolean;
  status?: number;
  error?: string;
  kinds?: number;
  schemes?: string[];
  networks?: string[];
  versions?: number[];
  signers?: string[];
  extensions?: string[];
  at: string;
}

const URL_RE = /https?:\/\/[^\s)<>\]`'"|,]+/g;

export function probeCandidates(text: string): string[] {
  const urls = [...new Set([...text.matchAll(URL_RE)].map(m => m[0].replace(/[.;:]+$/, "")))].filter(
    u => !/github\.com|npmjs\.com|pypi\.org|docs\.|gitbook|twitter\.com|x\.com\/|discord|t\.me|basescan|etherscan|solscan|youtube/.test(u),
  );
  const out: string[] = [];
  for (const u of urls) if (/\/supported\/?$/.test(u)) out.push(u.replace(/\/$/, ""));
  for (const u of urls) {
    let url: URL;
    try {
      url = new URL(u);
    } catch {
      continue;
    }
    const base = u.replace(/\/+$/, "");
    if (/facilitator|x402/i.test(url.pathname) || /^(facilitator|api|x402|pay)[.-]/i.test(url.hostname)) out.push(base + "/supported");
    out.push(url.origin + "/supported");
    if (!/facilitator/.test(url.pathname)) out.push(url.origin + "/facilitator/supported");
  }
  return [...new Set(out)].slice(0, 6);
}

export function summarizeSupported(json: any): Omit<ProbeResult, "url" | "ok" | "at"> | undefined {
  if (!json || !Array.isArray(json.kinds)) return undefined;
  const schemes = new Set<string>(), networks = new Set<string>(), versions = new Set<number>();
  for (const k of json.kinds) {
    if (k?.scheme) schemes.add(String(k.scheme));
    if (k?.network) networks.add(String(k.network));
    if (typeof k?.x402Version === "number") versions.add(k.x402Version);
  }
  const signers = new Set<string>();
  if (json.signers && typeof json.signers === "object") for (const v of Object.values(json.signers)) for (const a of Array.isArray(v) ? v : [v]) signers.add(String(a));
  return {
    kinds: json.kinds.length,
    schemes: [...schemes].sort(),
    networks: [...networks].sort(),
    versions: [...versions].sort(),
    signers: [...signers],
    extensions: Array.isArray(json.extensions) ? json.extensions.map(String) : undefined,
  };
}

export class Prober {
  private cache: Record<string, ProbeResult>;
  constructor(private file: string, private maxAgeMs = 24 * 3600_000) {
    this.cache = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }
  save() {
    writeFileSync(this.file, JSON.stringify(this.cache, null, 1));
  }
  async probeOne(url: string): Promise<ProbeResult> {
    const c = this.cache[url];
    if (c && Date.now() - new Date(c.at).getTime() < this.maxAgeMs) return c;
    const at = new Date().toISOString();
    let r: ProbeResult;
    try {
      // URLs come from PR text: only public https hosts, no redirects (they
      // could lead to the local network), at most 1 MB.
      const why = await notPublic(url);
      if (why) throw new Error(`not probed: ${why}`);
      const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "x402-pr-checks" }, signal: AbortSignal.timeout(10_000), redirect: "error" });
      const text = (await res.text()).slice(0, 1_000_000);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      const s = res.ok ? summarizeSupported(json) : undefined;
      r = s ? { url, ok: true, status: res.status, ...s, at } : { url, ok: false, status: res.status, error: res.ok ? "not a /supported response" : `HTTP ${res.status}`, at };
    } catch (e) {
      r = { url, ok: false, error: e instanceof Error ? e.message : String(e), at };
    }
    this.cache[url] = r;
    return r;
  }
  /** First candidate that answers like /supported, else the list of failures. */
  async probe(text: string): Promise<{ hit?: ProbeResult; tried: ProbeResult[] }> {
    const tried: ProbeResult[] = [];
    for (const u of probeCandidates(text)) {
      const r = await this.probeOne(u);
      tried.push(r);
      if (r.ok) return { hit: r, tried };
    }
    return { tried };
  }
}

/** Why a URL must not be fetched from this machine, or undefined when it is a public https host. */
export async function notPublic(raw: string): Promise<string | undefined> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "invalid URL";
  }
  if (u.protocol !== "https:") return "not https";
  if (u.username || u.password) return "credentials in URL";
  if (u.port && u.port !== "443") return "non-standard port";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return "IP address";
  if (host === "localhost" || /\.(localhost|local|internal|lan|home|corp|test|invalid)$/.test(host) || !host.includes(".")) return "local host name";
  try {
    const addrs = await lookup(host, { all: true });
    const bad = addrs.find(a => isPrivate(a.address));
    if (bad) return `resolves to ${bad.address}`;
  } catch {
    return "does not resolve";
  }
  return undefined;
}

export function isPrivate(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return isPrivate(v.slice(7));
    return v === "::1" || v === "::" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
