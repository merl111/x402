/**
 * Markdown-only PRs: Markdown cannot change a public API, so the API checks
 * (which build or load SDK code) do not run on them. The other checks still
 * run: inventory and wire read the spec Markdown, signing is cheap.
 */
import type { ChangedFile } from "./git.ts";

/** Documentation files: Markdown and MDX (the docs site is MDX). */
export const DOCS_FILE = /\.(md|mdx|markdown)$/i;
const paths = (files: ChangedFile[]) => files.flatMap(f => [f.path, f.oldPath].filter(Boolean) as string[]);

/** True when every path the PR touches (old and new names) is a docs file. */
export function isDocsOnly(files: ChangedFile[]): boolean {
  return files.length > 0 && paths(files).every(p => DOCS_FILE.test(p));
}

/** The checks a Markdown-only PR skips: the API checks, which build or load SDK code. */
export const API_CHECKS = ["api", "api-ts", "api-go", "api-py"];

/**
 * Which of the requested checks still run for this change, and why the others
 * were dropped. `checks` uses the CLI ids (api, api-ts, wire, …). Only the API
 * checks are skipped; wire, signing and inventory always run.
 */
export function docsOnlyPlan(files: ChangedFile[], checks: string[]): { run: string[]; skipped: string[]; reason?: string } {
  if (!isDocsOnly(files)) return { run: checks, skipped: [] };
  const skipped = checks.filter(c => API_CHECKS.includes(c));
  const run = checks.filter(c => !skipped.includes(c));
  return { run, skipped, reason: skipped.length ? `only Markdown/MDX changed (${files.length} file${files.length === 1 ? "" : "s"}): API checks skipped` : undefined };
}
