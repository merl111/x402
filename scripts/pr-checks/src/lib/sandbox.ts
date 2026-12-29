/**
 * Run the checks for a PR inside bubblewrap. The checks execute PR code: the
 * wire check imports the PR's Zod schemas and pydantic models, installs the
 * Python dependencies its pyproject names, and a TS fallback runs the PR's
 * tsup config. On a developer machine that code must not see the home
 * directory (SSH keys, gh / npm tokens) or the environment.
 *
 * Inside the sandbox:
 *   - the whole file system is read-only, /tmp is empty;
 *   - $HOME is <tool>/.work/sandbox-home (own caches for pnpm, uv, Go, npm,
 *     so the real caches cannot be poisoned); the real home is not visible
 *     except the tool runtimes named in RUNTIMES (read-only);
 *   - writable: the tool's .work/ and out/, and the x402 clone, except its
 *     .git/config and .git/hooks (both can make git run commands later,
 *     outside the sandbox);
 *   - the environment is cleared (PATH, HOME, LANG and PR_CHECKS_* only);
 *   - network stays on (pnpm, uv and Go download packages).
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "./git.ts";

export const IN_SANDBOX = "PR_CHECKS_IN_SANDBOX";

/** Read-only runtimes under $HOME that the checks need (node via nvm, uv and its Pythons, Go toolchains). */
const RUNTIMES = [".nvm", ".local/bin", ".local/share/uv/python", "go/bin", "sdk"];

export function haveBwrap(): boolean {
  return run("bwrap", ["--version"]).code === 0;
}

export function sandboxCommand(cmd: string, args: string[], opts: { toolRoot: string; repo: string; out: string }): string[] {
  const home = homedir();
  const sbHome = path.join(opts.toolRoot, ".work", "sandbox-home");
  mkdirSync(sbHome, { recursive: true });
  mkdirSync(opts.out, { recursive: true });
  const b: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--share-net",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", home,
  ];
  for (const r of RUNTIMES) {
    const p = path.join(home, r);
    if (existsSync(p)) b.push("--ro-bind", p, p);
  }
  // The tool itself stays read-only (its code and node_modules run outside later).
  b.push("--ro-bind", opts.toolRoot, opts.toolRoot);
  for (const w of [path.join(opts.toolRoot, ".work"), opts.out, opts.repo]) {
    mkdirSync(w, { recursive: true });
    b.push("--bind", w, w);
  }
  b.push("--bind", sbHome, sbHome);
  const git = path.join(opts.repo, ".git");
  for (const p of [path.join(git, "config"), path.join(git, "hooks")]) if (existsSync(p)) b.push("--ro-bind", p, p);
  b.push("--clearenv", "--setenv", "HOME", sbHome, "--setenv", "PATH", process.env.PATH ?? "/usr/bin:/bin", "--setenv", "LANG", process.env.LANG ?? "C.UTF-8");
  b.push("--setenv", "GOPATH", path.join(sbHome, "go"), "--setenv", "GOTOOLCHAIN", "local", "--setenv", IN_SANDBOX, "1");
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("PR_CHECKS_") && v !== undefined) b.push("--setenv", k, v);
  b.push("--chdir", opts.toolRoot, "--", cmd, ...args);
  return ["bwrap", ...b];
}
