# pr-checks

Review routing for x402 PRs: which PRs break something, who should look at them, and which PRs and issues are about the same thing. TypeScript, run with `tsx` on Node 22.

| Layer | Command | Covers | What it answers |
|---|---|---|---|
| **Checks** | `src/cli.ts` (one PR), `src/batch.ts` (all code PRs) | PRs touching SDK, spec or contract code | Does this break the wire format, a public SDK API, or touch signing code? Does it add a scheme or a chain? |
| **Triage** | `src/triage.ts` | every open PR and issue | What kind of change or request is it, who decides, and what else overlaps with it? |

In CI only the checks run, one PR at a time (see [CI](#ci)). Checking all open PRs and finding overlaps are local runs that only read from GitHub.

## Checking all open PRs locally

Needs Node 22, pnpm, an authenticated `gh` (only read calls), Go and `uv`. The first run builds the two Go tools into `.tools/bin`; without them the Go checks end as `incomplete`. Install bubblewrap (`bwrap`) too: the checks run PR code, and `batch.ts` runs each PR in a sandbox when `bwrap` is on the PATH (see [Security](#security)).

```bash
cd scripts/pr-checks
pnpm install

# A separate clone: every open PR head is fetched into it as refs/x402-pr-checks/pr/N.
# Without ./repo the tools use the x402 checkout they live in.
git clone https://github.com/x402-foundation/x402.git repo

npx tsx src/batch.ts --with-ts       # all checks on every open code PR
xdg-open out/open-prs/report.html
```

`gh pr list` reads the open PRs. A PR is checked when it touches `typescript/packages` (not legacy), `go/`, `python/x402/`, `specs/` or `contracts/` (`pr-checks.config.ts → batch`). Results are cached per head commit and check set in `out/open-prs/prs/N/` (`report.json`, `report.md`, `meta.json`), so a second run only redoes PRs pushed to since. The cache key covers the check code, its lockfile and `pr-checks.config.ts`. A PR whose run failed, or one of whose checks ended with status `error` (a problem of the run, such as a failed checkout, not of the PR), is reported as an error and checked again on the next run; a timeout is not retried.

PR heads are fetched 40 per `git fetch`. When a PR's head ref is gone (its branch or fork was deleted), that chunk is retried one ref at a time, and the PR is reported as not fetchable instead of failing its whole chunk.

`--jobs N` checks N PRs at a time, each in its own work directory (`.work/batch-N`); the default is a quarter of the CPU cores, at most 4. Unless `PR_CHECKS_TS_JOBS` is set, API Extractor's process budget (step 6 below) is divided between the jobs, so N jobs together use about as much memory as one.

```bash
npx tsx src/batch.ts                 # without the TypeScript API check (faster)
npx tsx src/batch.ts --pr 1234,5678  # only these PRs
npx tsx src/batch.ts --html-only     # rebuild the page from cached results
npx tsx src/batch.ts --jobs 8        # 8 PRs at a time
```

The page has summary tiles that filter (wire / API / signing / no label / errors), search over titles, authors, files and symbols, sorting, and expandable findings per PR. It needs no external assets.

## Finding overlaps

```bash
npx tsx src/batch.ts               # optional: its check labels are merged into the triage
npx tsx src/triage.ts --probe
xdg-open out/triage/report.html    # Overlaps tab
```

`triage.ts` reads every open PR and issue and groups those that share a key: PRs closing the same issue, the same scheme on the same network, the same new scheme, extension or SDK, the same listing entry, a shared topic word, or similar titles (see [Overlap groups](#overlap-groups)). `out/triage/triage.md` lists every group with links. For each group, compare the items, pick one, and close or merge the rest. Similar-title and topic groups are hints, not verdicts.

## Checks

| Check | Label | What it does |
|---|---|---|
| Wire format | `wire-breaking` | Exports the wire types to JSON Schema at the merge base and at the head, then diffs them: the Zod schemas in `@x402/core` and SIWx (`z.toJSONSchema`), TS payload / requirements / extra / authorization types (TypeScript compiler API, no build), Go structs with `json:` tags (`gotools/wireschema`) and Python pydantic models (`model_json_schema`). SDK exporters run only when the PR touches that SDK. Also flags a payment header name (`PAYMENT-SIGNATURE`, `X-PAYMENT`, …) that disappears from the spec, TS, Go or Python sources. A wire change of any severity in a PR that changes nothing under `specs/` also gets `spec-drift`. |
| API | `api-breaking` | For each SDK the PR touches: TypeScript with API Extractor (see below), Go with `apidiff -m` over the module, Python with griffe (static load). |
| Signing | `touches-signing` | Flags a changed source file when its path is signing code (`signers/`, `*verify*`, `*permit*`, `*eip712*`, contracts, …) or its changed lines mention signing primitives (`signTypedData`, `ecrecover`, `ed25519`, `transferWithAuthorization`, …). Whitespace-only changes are ignored, except in Python. |
| New schemes / mechanisms | `new-scheme`, `new-mechanism` | `new-scheme`: a scheme name that exists nowhere yet (a new `specs/schemes/<scheme>/` directory, or a new SDK scheme directory with at least two of `client` / `server` / `facilitator`). `new-mechanism`: a scheme on a chain where it wasn't before (a new SDK chain package, a new `scheme_<scheme>_<network>.md`, or a new `<chain>/<scheme>` implementation). A removed scheme or mechanism is breaking. |

Every finding has a severity:

- **breaking**: something that worked before is now rejected or gone. Sets the label.
- **review**: breaks older peers only once the new thing is used (a new enum value, a widened type, a field made optional, a new required interface member). The signing check reports only this level, and its label fires on it.
- **info**: purely additive.

A check that cannot compare part of a PR, for example because its code does not build, has the status `incomplete` instead of `ok`, and the report says so at the top. Its labels are then left as they are on the PR (`undecided.txt`).

A PR that changes only Markdown or MDX skips the API checks (`src/lib/docs-only.ts`); both names of a renamed file count. `--force` runs them anyway.

### TypeScript API check

For each changed package it needs the type declarations at the merge base and at the head:

1. `pnpm install` for the changed packages and their workspace dependencies.
2. `tsc --emitDeclarationOnly` per package, dependencies first and independent packages in parallel, into the folder the package's `types` point to. Two shims make the output match the `tsup` build: a re-exporting `.d.ts` for a `tsup` entry whose output name differs from its source, and ESM type stubs for each dependency.
3. Base and head run at the same time.
4. One API Extractor process per package and side handles every `exports` entry point, with one TypeScript program shared by all of them (`PR_CHECKS_AE_SHARED=0` turns sharing off).
5. Base reports are cached in `.work/api-ts-cache/`, one file per package, keyed by the package's git tree, the trees of its workspace dependencies, the top of `typescript/` (lockfile, shared tsconfig), the build mode, the check's own code and the checker's lockfile (so an API Extractor upgrade starts fresh). The newest four entries per package are kept. `--warm-ts-cache` fills the cache for every published package at `--base`; CI runs it on each push to main.
6. API Extractor runs at most as many processes as there are CPU cores and 1.5 GB slots of memory (`PR_CHECKS_TS_JOBS` overrides).

When the fast emit could give different types (tsc cannot resolve a module, cannot name an inferred type, or misses an entry point), the check falls back to the real build and says so in its note. Type errors that `tsup` emits the same way are tolerated. Environment switches:

| Variable | Effect |
|---|---|
| `PR_CHECKS_TS_BUILD=full` | always use the real build |
| `PR_CHECKS_NO_CACHE=1` | ignore the base cache |
| `PR_CHECKS_TSC_NOCHECK=1` | pass `--noCheck` to tsc: faster, but an unresolved import silently becomes `any` |
| `PR_CHECKS_TS_COMPAT=1` | ask the compiler whether a changed signature is compatible (below) |

API Extractor's report is diffed as text, so any changed declaration line counts as breaking, an added optional parameter too. With `PR_CHECKS_TS_COMPAT=1`, `scripts/api-compat.ts` checks that code written against the old declarations still compiles against the new ones:

| Declaration | Compatible when |
|---|---|
| function, const | the new one accepts every old argument list and returns what the old returned |
| class | its public members as above, and the new constructor accepts the old arguments |
| interface, type | assignable both ways |

Private members are ignored and generics get `any`. A compatible change is reported as `signature-changed-compatible` (info); an incompatible one keeps `signature-changed` (breaking) with the compiler's reason. Removed exports and entry points are always breaking.

### Run on one PR

Set up as in [Checking all open PRs locally](#checking-all-open-prs-locally). The Python check fetches griffe with `uvx`.

```bash
git -C repo fetch origin pull/1234/head:pr-1234
npx tsx src/cli.ts --base origin/main --head pr-1234

# Only the fast checks (no builds)
npx tsx src/cli.ts --checks wire,signing --base origin/main --head pr-1234
```

- `--repo PATH`: the x402 clone. Default: `./repo` if it exists, else the x402 checkout this folder is in.
- `--base REF`, `--head REF`: compares `merge-base(base, head)` with `head`, like GitHub's "Files changed" tab.
- `--checks wire,api,signing`: which checks to run.
- `--out DIR`: where `report.json`, `report.md` (the PR comment), `labels.txt` and `undecided.txt` go. Default `out/`.
- `--fail-on never|breaking|review`: sets the exit code. Default `never`. The exit code is 3 when a check itself errored.
- `--keep-worktrees`: keep `.work/base` and `.work/head` for debugging.
- `--force`: run the API checks on a Markdown-only PR too.

The API check creates detached worktrees under `.work/`, installs and emits declarations there, and removes them afterwards. It writes nothing else to the repo.

## CI

Two workflows:

- **`.github/workflows/labeler-analyze.yml`** runs on `pull_request`. It checks out the PR head, and the checker from the base commit (a sparse checkout of `scripts/pr-checks`), so a PR that edits the checker cannot change how it is checked. It runs `src/cli.ts`, writes `report.md` to the job summary and uploads `report.md`, `labels.txt`, the PR number and the head SHA as an artifact. It runs the PR's code, so it has a read-only token and no secrets. On a push to main that touches `typescript/` or the checker, the `warm-cache` job saves the base-side API reports and the pnpm store with `actions/cache`; PRs only restore them. While the base branch has no checker, the job does nothing.
- **`.github/workflows/labeler.yml`** sets labels and comments with a write token, so it works on PRs from forks. It never checks out or runs PR code, only `src/ci/label.ts` from the default branch.
  - `pull_request_target`: area labels from the PR's changed files, synced (labels that no longer match are removed); the commit-signing check (`unverified` label and a sticky comment while any commit is unverified, and the job fails); `touches-signing`, `new-scheme` and `new-mechanism`, which only need git; `needs-rebase` while the PR conflicts with its base.
  - `push` to main: `needs-rebase` for open PRs that now conflict (`--stage rebase`). PRs opened before the workflow reached main are left alone. To label those too, run the workflow by hand with `all_prs`: it sets the label but never comments on them.
  - `workflow_run` after the analyze workflow: check labels and the report comment from the artifact. The artifact is untrusted: the PR number must have the run's head commit, only names from `config.labels.checks` become labels, and the comment must start with the `<!-- x402-pr-checks -->` marker. When the run failed or timed out, the comment says that there is no result for that commit.

GitHub blocks `pull_request_target` in public repositories by default since 2 December 2026. The repository needs an Actions policy (Settings → Actions → Policies) for `.github/workflows/labeler.yml` that allows `pull_request_target`, `workflow_run`, `push` and `workflow_dispatch`.

`--dry-run` only reads from GitHub and prints what it would change:

```bash
npx tsx src/ci/label.ts --stage paths --pr 1234 --dry-run
npx tsx src/ci/label.ts --stage checks --artifact out --head-sha <sha> --dry-run
```

### Labels

All label rules are in `pr-checks.config.ts → labels`.

| Label | Set when |
|---|---|
| `typescript`, `go`, `python`, `java` | a file of that language changed |
| one per network (`evm`, `svm`, `stellar`, …) | that network's mechanism or signer code, or a `scheme_*_<network>.md` spec, changed. Networks come from the base branch (`.github/labeler-networks.json` plus every mechanism folder), never from the PR, so a PR cannot create labels. |
| `legacy`, `examples`, `specs`, `docs`, `website`, `ci` | files changed under that area |
| `needs-rebase` | the PR has merge conflicts with its base. The author gets a comment that the PR won't be reviewed and the checks can't run until it is rebased; label and comment go away once it merges cleanly. |
| `breaking-wire` | the wire format changed so that other implementations (SDKs, facilitators) can no longer read it: needs a spec change and coordination |
| `breaking-api` | code written for the old SDK version no longer compiles: needs a major version |
| `spec-drift` | the wire check found any change, an added optional field too, and the PR changes nothing under `specs/`. New types for a network or extension that already has a spec don't count. |
| `touches-signing`, `new-scheme`, `new-mechanism` | from the checks above |
| `unverified` | a commit of the PR is not verified |

Two check names that map to the same label in `labels.checks` are merged.

## Triage

Tags every open PR and issue, routes it, and groups items that are about the same thing. Rules live in `src/triage/classify.ts`; word lists, paths and thresholds in `triage.config.ts`, kept apart from `pr-checks.config.ts` so tuning the triage doesn't invalidate cached check results.

```bash
npx tsx src/triage.ts            # all open PRs and issues
npx tsx src/triage.ts --probe    # also GET <facilitator>/supported for facilitator listing PRs (cached a day)
npx tsx src/triage.ts --offline  # reuse the last PR and issue lists, fetch nothing
npx tsx src/triage.ts --pr 1234  # only these PRs (issues still listed)
```

It needs no builds: it compares each PR's changed files and lines with `origin/main`. When `out/open-prs/prs/N/report.json` exists for the PR's current head, its check labels are merged in.

### On PRs

| Tag | Fires when | Route |
|---|---|---|
| `new-scheme` | a new `specs/schemes/<scheme>/` directory, a spec file naming a scheme that exists nowhere, or a new SDK scheme directory with an unknown name. A hint counts how often the spec mentions exact / upto. | Erik |
| `scheme-binding` | a new `scheme_<scheme>_<network>.md` for a scheme that exists. Flags a suffix that is not a known network name (probably a method, not a chain). | core, after an AI hardening pass |
| `scheme-variant` | the suffix is a known network plus more (`exact_evm_shielded`): a payment flow inside an existing binding | core |
| `spec-update`, `core-spec` | an existing spec file (not README / CONTRIBUTING / templates) changed or removed. Counts changed MUST / SHALL lines and names the file's CODEOWNERS team. `core-spec`: the protocol spec or a transport spec. | core; breaking → TSC or the area's owners |
| `extension`, `new-extension` | touches `specs/extensions/`, an SDK extension directory or `docs/extensions/`. New only when a spec or SDK file adds a name not on main that doesn't extend an existing one. | core |
| `listing-facilitator`, `listing-extension`, `listing-sdk` | a row in `docs/dev-tools/*.md` is added, edited or removed. Names already on main and removed rows are flagged. Facilitator rows get free / API key / account read from the row and PR body; with `--probe`, `GET /supported` is tried. | facilitator: /supported and signers |
| `new-sdk` | files under a new top-level language directory | TSC |
| `codeowners` | CODEOWNERS changes; new teams and owners without a commit on main are flagged | core |
| `new-dependency`, `shared-chain-dep` | a runtime dependency added to an SDK manifest (`@x402/*` ignored). `shared-chain-dep`: a chain library in a package every user loads (core, extensions, http, mcp). | core |
| `first-time-contributor` | the author has no commit on the default branch (bots excluded) | |
| `docs-only` | only docs / Markdown outside specs, and no listing | |
| `stale` | no update for 90 days | |
| `overlap` | in an overlap group (similar-title and same-extension groups don't count) | |

### On issues

| Tag | Fires when |
|---|---|
| `issue-bug` | `[Bug]` title or `bug` label; otherwise failure words (fails, throws, rejects, …) unless the title is an explicit proposal |
| `scheme-proposal` | proposes something and names a scheme or binding. A backticked unknown scheme name becomes a new scheme idea for Erik. |
| `flow-proposal` | proposes an asset transfer method in an existing scheme |
| `extension-proposal` | proposes an extension; backticked names not on main become overlap keys |
| `spec-question`, `facilitator`, `sdk-request`, `showcase`, `automated` | title patterns in `triage.config.ts → issueKinds` |
| `has-open-pr` | an open PR says it closes it; mere mentions are listed as info |
| `stale`, `overlap` | as for PRs |

### Overlap groups

Two items land in one group when they share a key:

| Key | Built from |
|---|---|
| same issue | two or more open PRs say "fixes / closes / resolves #N" |
| scheme × network binding | a new `scheme_<s>_<net>.md` or SDK `<chain>/<scheme>/` dir not on main; issues whose title proposes that scheme on that network |
| new scheme / extension / SDK language | the normalized name |
| listing entry | the normalized product name of an added row |
| topic | a topic word (receipt, escrow, discovery, …) in the title of an extension or scheme proposal |
| same extension | two or more PRs changing the same existing extension |
| similar title | Jaccard ≥ 0.5 over content words, at least 3 shared: a hint, not a verdict |

### Facilitator probe

For each facilitator listing PR, `--probe` collects URLs from the added row and the PR body (skipping GitHub, docs and explorer links) and tries up to six `/supported` candidates. The first answer with a `kinds` array counts; it reports kinds, schemes, x402 versions, networks and signers, and flags a `/supported` without signers or a listing with no working endpoint. Plain GETs to public https hosts, no credentials, no redirects, cached for a day in `out/triage/probe-cache.json`.

### Output

In `out/triage/`: `report.html` (tabs for PRs, issues and overlap groups, no external assets), `triage.md` (tag counts and overlap groups), `triage.json` (everything) and `labels.tsv` (kind, number, labels per item).

## Security

The wire check imports the PR's Zod schemas and pydantic models (`uvx` installs the dependencies its `pyproject.toml` names), and a TypeScript fallback runs the PR's `tsup.config.ts`. So a PR author can run code wherever the checks run.

In CI the analyze workflow has no secrets and a read-only token (`persist-credentials: false`); the worst a PR can do is lie in its own artifact. The label workflow, which has the write token, never runs PR code, and:

- takes only label names from the config's fixed list, and only for the PR and head SHA it was triggered for;
- runs signing and inventory itself on the PR's commits (read as git objects), on `pull_request_target` and so whatever happens to the analyze run, so `touches-signing`, `new-scheme` and `new-mechanism` cannot be suppressed. `breaking-wire`, `breaking-api` and `spec-drift` come from the analyze job, so a PR that tampers with the checker can hide them: they are a hint for reviewers, not a gate;
- breaks `@mentions` in the report comment. The rest of the comment text comes from the artifact, so a PR that tampers with the checker can also change what the comment says.

No workflow reads a secret. Keep the repository setting that requires approval before workflows run on PRs from first-time contributors.

Locally, `batch.ts` runs every PR in bubblewrap (`--sandbox` on `cli.ts`, `src/lib/sandbox.ts`): read-only file system, an empty home, cleared environment, own pnpm / uv / Go caches; only `.work/`, `out/` and the clone are writable, except `.git/config` and `.git/hooks`. Network stays on for package installs. `--no-sandbox` turns it off with a warning.

## Layout

```
pr-checks.config.ts              check paths, globs, keyword lists, label rules
triage.config.ts                 triage word lists, listing paths, dependency → chain map, thresholds
src/cli.ts                       checks on one PR, reports, exit code
src/batch.ts                     checks on all open code PRs, cached per head commit
src/triage.ts                    triage of all open PRs and issues, overlap groups
src/html.ts                      the report page (batch and triage)
src/checks/wire/                 json-schema-diff.ts (the rules), headers.ts, sdk-types.ts, index.ts
src/checks/api/                  ts.ts (declarations, API Extractor, base cache), go.ts, python.ts, api-report-diff.ts
src/checks/signing.ts
src/checks/inventory.ts          new schemes and mechanisms
src/ci/label.ts                  applies labels and comments on GitHub (--dry-run only reads)
src/lib/                         git, labels, Markdown-only rule, report format, sandbox, --repo default
src/triage/                      facts on main, classification, overlaps, dependencies, facilitator probe
scripts/                         child processes: Zod / TS type / pydantic export, API Extractor, API compatibility, griffe
gotools/wireschema               Go structs → JSON Schema
test/                            unit tests (npx vitest run)
```

## Known limits

- Wire coverage: Python mechanism types are dataclasses serialized by hand-written `to_dict()`, so only the pydantic models are covered. TS types are picked by name (`wire.sdkTypes.typescript.namePattern`); types from external packages compare as `any`. Go types with their own `MarshalJSON` are skipped. The legacy v1 package is skipped.
- Cross-SDK drift isn't checked (for example a field required in TS but `omitempty` in Go).
- A changed `pattern` or regex is always breaking: the tool cannot prove the new one accepts everything the old one did.
- The TS compatibility check compares interfaces and types in both directions, so a type that only widens (`memo?: string` → `string | null`) still counts as breaking. Enums and namespaces keep the text verdict. A class gaining a required abstract member is not seen.
- apidiff reports types that moved behind an alias as `changed from T to T`; those are downgraded to review.
- The signing check is a heuristic for routing reviews, not a verdict. It matches names in changed lines, so code that hides them (a renamed import, a computed property) gets no label. Tune `pr-checks.config.ts → signing` if it is too noisy.
- Triage reads titles and file paths, not meaning: use the tags to sort, not to decide. Whether a new scheme is "just a payment flow" and whether a spec change is breaking stay judgment calls; the tool gives hints (exact / upto mention counts, normative line counts).
- `first-time-contributor` relies on the contributors API, which only knows commits on the default branch linked to a GitHub account.
