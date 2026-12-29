# pr-checks

Tools for reviewing x402 PRs. TypeScript, run with `tsx` on Node 22.

| Tool | Command | Runs | Answers |
|---|---|---|---|
| **Checks** | `src/cli.ts` (one PR), `src/batch.ts` (all open PRs) | in CI and locally | Does this PR break the wire format or a public SDK API, touch signing code, or add a scheme or a chain? |
| **Labeler** | `src/ci/label.ts` | in CI | Sets the [labels](#labels) and the report comment. |
| **Triage** | `src/triage.ts` | locally only | What kind of change or request is it, who decides, and what overlaps with it? Never changes anything on GitHub. |

## Setup

Needs Node 22, pnpm, Go, `uv` and an authenticated `gh`; local runs only read from GitHub. Install bubblewrap (`bwrap`) too: the checks run PR code, and `batch.ts` sandboxes each PR when it finds `bwrap` (see [Security](#security)).

```bash
cd scripts/pr-checks
pnpm install
git clone https://github.com/x402-foundation/x402.git repo   # PR heads are fetched here, not into your checkout
```

The first run builds two Go tools into `.tools/bin`. Without them the Go checks end as `incomplete`.

## Checks

```bash
# One PR
git -C repo fetch origin pull/1234/head:pr-1234
npx tsx src/cli.ts --sandbox --base origin/main --head pr-1234

# Every open PR that touches SDK, spec or contract code
npx tsx src/batch.ts --with-ts       # without --with-ts: skips the slow TypeScript API check
xdg-open out/open-prs/report.html
```

`--help` lists all options. `batch.ts` caches results per head commit, so a second run only checks PRs that changed.

| Check | Label | What it does |
|---|---|---|
| Wire format | `breaking-wire`, `spec-drift` | Exports the wire types (Zod, TS types, Go structs, pydantic models) to JSON Schema at the merge base and at the head, and diffs them. Also flags a payment header name that disappears. |
| API | `breaking-api` | Diffs the public API of each SDK the PR touches: API Extractor (TypeScript), apidiff (Go), griffe (Python). Skipped when a PR changes only Markdown. |
| Signing | `touches-signing` | Matches changed paths and lines against signing and verification names. |
| New schemes / mechanisms | `new-scheme`, `new-mechanism` | Looks for scheme names, and scheme and chain pairs, that are not on the base branch. |

Findings are `breaking` (something that worked is now rejected or gone), `review` (breaks older peers only once the new thing is used) or `info` (additive). A check that cannot compare part of a PR, for example because its code does not build, is `incomplete`, and its labels stay as they are on the PR.

The TypeScript check compares declarations as text, so an added optional parameter counts as breaking too. `PR_CHECKS_TS_COMPAT=1` asks the compiler whether old code still compiles. `src/checks/api/ts.ts` describes the other switches and the cache.

## CI

- **`labeler-analyze.yml`** (`pull_request`) runs the checks on the PR's code with a read-only token and no secrets, and uploads the result as an artifact. The checker itself comes from the base commit. On a push to main it refreshes the TypeScript API cache.
- **`labeler.yml`** has the write token and never runs PR code.
  - `pull_request_target`: area labels, commit signatures, signing code, new schemes and mechanisms, merge conflicts.
  - `workflow_run`: labels and comment from the analyze artifact.
  - `push` to main: `needs-rebase` on open PRs that now conflict. PRs opened before the workflow reached main are left alone; run it by hand with `all_prs` to label those too, without comments.

GitHub blocks `pull_request_target` in public repositories by default. The repository needs an Actions policy (Settings → Actions → Policies) for `.github/workflows/labeler.yml` that allows `pull_request_target`, `workflow_run`, `push` and `workflow_dispatch`.

To see what the labeler would do, without changing anything:

```bash
npx tsx src/ci/label.ts --stage paths --pr 1234 --dry-run
```

### Labels

These are all the labels set on PRs. The rules are in `pr-checks.config.ts → labels`.

| Label | Set when |
|---|---|
| `typescript`, `go`, `python`, `java`, `legacy`, `examples`, `specs`, `docs`, `website`, `ci` | files of that language or area changed |
| one per network (`evm`, `svm`, …) | that network's mechanism, signer code or scheme spec changed. Only networks on the base branch count. |
| `breaking-wire` | other implementations can no longer read the wire format |
| `breaking-api` | code written for the old SDK version no longer compiles |
| `spec-drift` | the wire format changed, even additively, and nothing under `specs/` did |
| `touches-signing`, `new-scheme`, `new-mechanism` | see [Checks](#checks) |
| `needs-rebase` | the PR conflicts with its base. The author gets a comment; both go away once it merges cleanly. |
| `unverified` | a commit is not verified. The author gets a comment and the job fails; label and comment go away once all commits are verified. |

## Triage

```bash
npx tsx src/triage.ts              # all open PRs and issues; --offline reuses the last lists
xdg-open out/triage/report.html    # tabs for PRs, issues and overlaps
```

Tags every open PR and issue, suggests who decides, and groups items about the same thing: PRs that close the same issue, the same scheme on the same network, the same new scheme, extension or SDK, a shared topic, or similar titles. If `batch.ts` has results for a PR's current head, they are merged in.

The tags (`scheme-binding`, `spec-update`, `new-extension`, `listing`, …) exist only in this report. They are not GitHub labels. `new-scheme` is the one name that is both; each tool finds it by its own rules. The tags are described in `src/triage/classify.ts`, and the word lists and thresholds are in `triage.config.ts`.

Triage reads titles and file paths, not meaning. Use it to sort, not to decide.

## Security

The checks run code from the PR: the wire check imports its schemas, and a TypeScript fallback runs its build config.

- **In CI** that happens only in the analyze job, which has a read-only token and no secrets. A PR can still fake its own artifact, so `breaking-wire`, `breaking-api`, `spec-drift` and the report comment are hints, not a gate. The labeler accepts only known label names, only for the PR and commit the run belongs to, and computes `touches-signing`, `new-scheme` and `new-mechanism` itself.
- **Locally**, `batch.ts` and `cli.ts --sandbox` use bubblewrap: read-only file system, empty home, cleared environment. The network stays on for package installs.

Keep the repository setting that requires approval before workflows run for first-time contributors.

## Known limits

- Not covered by the wire check: Python dataclasses with a hand-written `to_dict()`, Go types with their own `MarshalJSON`, the legacy v1 package, and drift between the SDKs.
- A changed `pattern` always counts as breaking.
- The signing check matches names, so code that hides them (a renamed import, a computed property) gets no label.
