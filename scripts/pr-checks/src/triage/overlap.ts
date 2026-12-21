/**
 * Overlap between open PRs and issues: items that share a key (the same
 * scheme × network binding, the same new scheme or extension, the same listing
 * entry, the same new SDK language, the same extension topic) and pairs whose
 * titles are very similar.
 */
import { triageConfig as tc } from "../../triage.config.ts";
import { contentWords } from "./classify.ts";

export interface ItemRef {
  kind: "pr" | "issue";
  number: number;
  title: string;
  keys: string[];
  refs: number[];
}

export interface OverlapGroup {
  key: string;
  /** binding | scheme | extension | extension-touch | listing | sdk | topic | similar-title | references */
  kind: string;
  label: string;
  items: { kind: "pr" | "issue"; number: number }[];
  /** For similar-title: shared words and score. */
  note?: string;
}

const KIND_LABEL: Record<string, (rest: string) => string> = {
  binding: r => `same scheme binding: ${r.replace("/", " on ")}`,
  scheme: r => `same new scheme: ${r}`,
  extension: r => `same new extension: ${r}`,
  "extension-touch": r => `PRs changing the same extension: ${r}`,
  listing: r => {
    const [k, n] = r.split(":");
    return `same ${k} listing entry: ${n}`;
  },
  sdk: r => `same new SDK language: ${r}`,
  topic: r => `extension / scheme proposals about "${r}"`,
};

export function overlapGroups(items: ItemRef[]): OverlapGroup[] {
  const byKey = new Map<string, ItemRef[]>();
  for (const it of items) for (const k of it.keys) byKey.set(k, [...(byKey.get(k) ?? []), it]);
  const groups: OverlapGroup[] = [];
  for (const [key, its] of byKey) {
    if (its.length < 2) continue;
    const [kind, ...rest] = key.split(":");
    // Changes to an existing extension only count when two PRs do it (issues are not "changes").
    if (kind === "extension-touch" && its.filter(i => i.kind === "pr").length < 2) continue;
    groups.push({ key, kind, label: (KIND_LABEL[kind] ?? (r => r))(rest.join(":")), items: its.map(i => ({ kind: i.kind, number: i.number })) });
  }

  // Similar titles: Jaccard over content words.
  const words = items.map(i => contentWords(i.title));
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      const A = words[a], B = words[b];
      if (A.size < 2 || B.size < 2) continue;
      let inter = 0;
      for (const w of A) if (B.has(w)) inter++;
      if (inter < tc.similarityMinShared) continue;
      const j = inter / (A.size + B.size - inter);
      if (j < tc.similarityThreshold) continue;
      // Skip pairs already grouped by a key.
      const shared = items[a].keys.some(k => items[b].keys.includes(k));
      if (shared) continue;
      groups.push({
        key: `similar:${items[a].number}-${items[b].number}`,
        kind: "similar-title",
        label: `similar titles (${Math.round(j * 100)}% word overlap)`,
        items: [items[a], items[b]].map(i => ({ kind: i.kind, number: i.number })),
        note: [...A].filter(w => B.has(w)).join(", "),
      });
    }
  }

  const order = ["binding", "scheme", "extension", "sdk", "listing", "topic", "extension-touch", "similar-title"];
  return groups.sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind) || y.items.length - x.items.length || x.key.localeCompare(y.key));
}

/** Open PRs that reference an issue (by #N or URL in their body). */
export function prsReferencing(items: ItemRef[]): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (const it of items) if (it.kind === "pr") for (const r of it.refs) m.set(r, [...(m.get(r) ?? []), it.number]);
  return m;
}
