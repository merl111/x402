import { run } from "./git.ts";

/** The local ref a PR head is fetched to. */
export const prHeadRef = (n: number) => `refs/x402-pr-checks/pr/${n}`;

/** Whether the commit is in the clone. */
export const haveCommit = (repo: string, sha: string) => run("git", ["-C", repo, "cat-file", "-e", `${sha}^{commit}`]).code === 0;

/**
 * Fetch refs/pull/N/head for each PR into refs/x402-pr-checks/pr/N, 40 per
 * `git fetch`. A fetch fails as a whole when one of its refs is gone (a PR whose
 * head branch or fork was deleted), so a failed chunk is retried one ref at a
 * time: one bad PR then costs only itself. Returns the PRs that could not be fetched.
 */
export function fetchPrHeads(repo: string, numbers: number[], log: (msg: string) => void = console.error): number[] {
  const fetch = (ns: number[]) => run("git", ["-C", repo, "fetch", "--quiet", "--no-tags", "origin", ...ns.map(n => `+refs/pull/${n}/head:${prHeadRef(n)}`)]);
  const failed: number[] = [];
  for (let i = 0; i < numbers.length; i += 40) {
    const chunk = numbers.slice(i, i + 40);
    if (fetch(chunk).code === 0) continue;
    for (const n of chunk) {
      const r = fetch([n]);
      if (r.code !== 0) {
        failed.push(n);
        log(`  could not fetch the head of #${n}: ${r.stderr.trim().split("\n").at(-1)}`);
      }
    }
  }
  return failed;
}
