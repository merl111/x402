/**
 * Runtime dependencies an SDK PR adds. Carson's concern from the core weekly:
 * extensions and other shared packages are loaded by every user, so a Solana
 * user should not end up pulling Ethereum libraries (and the other way round).
 * Parsers are deliberately small: package.json (dependencies, peer, optional),
 * go.mod (require), pyproject.toml ([project] dependencies and optional extras).
 */
import { triageConfig as tc } from "../../triage.config.ts";

export interface DepChange {
  manifest: string;
  /** package names added as runtime dependencies (for pyproject: "extra:name" for optional extras) */
  added: string[];
}

export const isManifest = (p: string) => tc.manifests.some(r => new RegExp(r).test(p));
export const isShared = (p: string) => tc.sharedManifests.some(r => new RegExp(r).test(p));
export const chainOf = (dep: string): string | undefined => {
  for (const [chain, re] of Object.entries(tc.chainDeps)) if (new RegExp(re, "i").test(dep)) return chain;
  return undefined;
};

export function depsOf(manifest: string, text: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  if (manifest.endsWith("package.json")) {
    try {
      const j = JSON.parse(text);
      for (const k of ["dependencies", "peerDependencies", "optionalDependencies"]) for (const d of Object.keys(j[k] ?? {})) out.add(d);
    } catch {}
  } else if (manifest.endsWith("go.mod")) {
    let block = false;
    for (const raw of text.split("\n")) {
      const l = raw.trim();
      if (l.startsWith("require (")) block = true;
      else if (block && l === ")") block = false;
      else if (block && l && !l.startsWith("//")) out.add(l.split(/\s+/)[0]);
      else if (l.startsWith("require ") && !l.includes("(")) out.add(l.split(/\s+/)[1]);
    }
  } else if (manifest.endsWith("pyproject.toml")) {
    let section = "";
    let arrayKey: string | undefined;
    for (const raw of text.split("\n")) {
      const l = raw.replace(/#.*/, "").trim();
      const sec = l.match(/^\[([^\]]+)\]$/);
      if (sec) {
        section = sec[1];
        arrayKey = undefined;
        continue;
      }
      const start = l.match(/^([A-Za-z0-9_.-]+)\s*=\s*\[(.*)$/);
      if (start && ((section === "project" && start[1] === "dependencies") || section === "project.optional-dependencies")) {
        arrayKey = section === "project" ? "" : start[1];
        addPy(start[2], arrayKey, out);
        if (start[2].includes("]")) arrayKey = undefined;
        continue;
      }
      if (arrayKey !== undefined) {
        addPy(l, arrayKey, out);
        if (l.includes("]")) arrayKey = undefined;
      }
    }
  }
  return out;
}

function addPy(s: string, extra: string, out: Set<string>) {
  for (const m of s.matchAll(/["']([A-Za-z0-9_.-]+)(\[[^\]]*\])?[^"']*["']/g)) {
    const name = m[1].toLowerCase().replace(/_/g, "-");
    if (name === "x402") continue; // self-reference in extras
    out.add(extra ? `${extra}:${name}` : name);
  }
}

export function addedDeps(manifest: string, before: string | undefined, after: string | undefined): DepChange | undefined {
  const a = depsOf(manifest, before), b = depsOf(manifest, after);
  const added = [...b].filter(d => !a.has(d)).sort();
  return added.length ? { manifest, added } : undefined;
}
