import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run, Worktrees } from "../src/lib/git.ts";
import { fetchPrHeads, haveCommit } from "../src/lib/pr-heads.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "pr-heads-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const sh = (cwd: string, ...args: string[]) => {
  const r = run("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

/** An "origin" with refs/pull/N/head for the given PRs, and an empty clone of it. */
function setup(prs: number[]) {
  const origin = path.join(tmp, `origin-${prs.join("-")}`);
  const clone = path.join(tmp, `clone-${prs.join("-")}`);
  run("git", ["init", "-q", "-b", "main", origin]);
  sh(origin, "commit", "-q", "--allow-empty", "-m", "base");
  const heads: Record<number, string> = {};
  for (const n of prs) {
    sh(origin, "commit", "-q", "--allow-empty", "-m", `pr ${n}`);
    heads[n] = sh(origin, "rev-parse", "HEAD");
    sh(origin, "update-ref", `refs/pull/${n}/head`, heads[n]);
  }
  run("git", ["init", "-q", clone]);
  sh(clone, "remote", "add", "origin", origin);
  return { clone, heads };
}

describe("fetchPrHeads", () => {
  it("fetches the other PRs of a chunk when one PR's head ref is gone", () => {
    const { clone, heads } = setup([1, 2, 4]);
    const failed = fetchPrHeads(clone, [1, 2, 3, 4], () => {});
    expect(failed).toEqual([3]);
    for (const n of [1, 2, 4]) expect(haveCommit(clone, heads[n])).toBe(true);
  });

  it("fetches all heads with one fetch when every ref exists", () => {
    const { clone, heads } = setup([7, 8]);
    expect(fetchPrHeads(clone, [7, 8], () => {})).toEqual([]);
    expect(haveCommit(clone, heads[8])).toBe(true);
  });
});

describe("Worktrees", () => {
  it("replaces a locked worktree whose directory is gone", () => {
    const { clone, heads } = setup([5]);
    fetchPrHeads(clone, [5], () => {});
    const work = path.join(tmp, "work");
    const dir = new Worktrees(clone, work).checkout("head", heads[5]);
    // What a run killed during `git worktree add` leaves: registered, locked, no directory.
    sh(clone, "worktree", "lock", dir);
    rmSync(dir, { recursive: true, force: true });
    expect(new Worktrees(clone, work).checkout("head", heads[5])).toBe(dir);
    expect(haveCommit(dir, heads[5])).toBe(true);
  });
});
