import type { Config } from "../../../pr-checks.config.ts";
import type { Worktrees } from "../../lib/git.ts";

export const API_LABEL = "api-breaking";

export interface ApiContext {
  repo: string;
  baseSha: string;
  headSha: string;
  toolRoot: string;
  workDir: string;
  trees: Worktrees;
  config: Config;
  log: (msg: string) => void;
}
