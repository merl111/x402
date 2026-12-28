import { execFileSync, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command, never throw; caller decides what a non-zero exit means. */
export function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}): RunResult {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.error) return { code: -1, stdout: "", stderr: String(r.error) };
  return { code: r.status ?? -1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
}

/** Run a command and throw with stderr on failure. */
export function mustRun(cmd: string, args: string[], opts: SpawnSyncOptions = {}): string {
  const r = run(cmd, args, opts);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}):\n${r.stderr.slice(-4000) || r.stdout.slice(-4000)}`);
  }
  return r.stdout;
}

export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

export function revParse(repo: string, ref: string): string {
  return git(repo, "rev-parse", "--verify", `${ref}^{commit}`).trim();
}

/** The commit PR diffs are taken against: merge-base(base, head), like GitHub's "Files changed". */
export function mergeBase(repo: string, base: string, head: string): string {
  return git(repo, "merge-base", base, head).trim();
}

export interface ChangedFile {
  status: string; // A, M, D, R…
  path: string;
  oldPath?: string;
}

export function changedFiles(repo: string, from: string, to: string): ChangedFile[] {
  const out = git(repo, "diff", "--name-status", "-M", "-z", from, to);
  const parts = out.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = parts[i++];
      const p = parts[i++];
      files.push({ status: status[0], path: p, oldPath });
    } else {
      files.push({ status, path: parts[i++] });
    }
  }
  return files;
}

/** Unified diff with zero context, used for keyword scanning of added/removed lines. */
export function unifiedDiff(repo: string, from: string, to: string, paths: string[] = [], opts: { ignoreWhitespace?: boolean } = {}): string {
  // --text: a NUL byte in a source file must not turn its diff into "Binary files differ".
  // The rest keeps paths as they are, whatever the user's git config says.
  return git(repo, "-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--src-prefix=a/", "--dst-prefix=b/", "-M", ...(opts.ignoreWhitespace ? ["--ignore-all-space"] : []), from, to, "--", ...paths);
}

/**
 * Materialize a commit as a detached worktree under workDir/name. Worktrees are
 * created in the repository the tool was pointed at (a dedicated clone, or the
 * CI checkout) and removed again by cleanup().
 */
export class Worktrees {
  private created: string[] = [];
  constructor(
    private repo: string,
    private workDir: string,
  ) {
    mkdirSync(workDir, { recursive: true });
  }

  /** Returns the worktree path. Reuses an existing one at the same commit. */
  checkout(name: string, sha: string): string {
    const dir = path.resolve(this.workDir, name);
    if (existsSync(dir)) {
      const cur = run("git", ["-C", dir, "rev-parse", "HEAD"]).stdout.trim();
      if (cur === sha) return dir;
      this.remove(dir);
    }
    // Twice --force: also replaces a worktree git still has registered (and locked) at this
    // path although its directory is gone, as a run killed during `worktree add` leaves behind.
    mustRun("git", ["-C", this.repo, "worktree", "add", "--detach", "--force", "--force", dir, sha]);
    this.created.push(dir);
    return dir;
  }

  private remove(dir: string) {
    run("git", ["-C", this.repo, "worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    run("git", ["-C", this.repo, "worktree", "prune"]);
  }

  cleanup() {
    for (const d of this.created) this.remove(d);
    this.created = [];
  }
}

let goOk: boolean | undefined;
/** Whether a Go toolchain is on PATH (apidiff and wireschema need it to load packages). */
export function haveGo(): boolean {
  goOk ??= run("go", ["version"]).code === 0;
  return goOk;
}
