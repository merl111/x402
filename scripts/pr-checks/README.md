# x402-pr-checks

Review routing for [x402-foundation/x402](https://github.com/x402-foundation/x402): which open PRs break something, who should look at them, and which PRs and issues are about the same thing. Written in TypeScript, run with `tsx` on Node 22. Read-only towards GitHub: it lists PRs and issues with `gh` and never sets labels or comments (the example CI workflow in `ci/` is the only part meant to write labels).

It has two layers:

| Layer | Command | Covers | What it answers |
|---|---|---|---|
| **Checks** | `src/cli.ts` (one PR), `src/batch.ts` (all code PRs) | PRs touching SDK, spec or contract code | Does this break the wire format, a public SDK API, or touch signing code? Does it add a scheme or a chain? |
| **Triage** | `src/triage.ts` | every open PR **and** issue | What kind of change or request is it, who decides (per the core-weekly defaults), and what else overlaps with it? |

The triage page merges the check results in, so the usual run is:

```bash
pnpm install
npx tsx src/batch.ts            # checks on every code PR, ~15 min cold, cached per head commit afterwards
npx tsx src/triage.ts --probe   # tags + routing + overlaps for all PRs and issues, ~1 min
xdg-open out/triage/report.html
```

## How decisions are made

The routing follows the defaults agreed in the x402 core weekly of 2026-12-10. They are defaults, not hard rules: the tool says who should look, people decide.

### Pull requests

```mermaid
flowchart TD
    PR([Open PR]) --> CHK[Checks: wire / API / signing / inventory]
    PR --> TRI[Triage: changed files and lines vs. main]

    CHK -->|wire-breaking or api-breaking| BRK{{Breaking change}}
    CHK -->|touches-signing| SIGN[Security-minded review]

    TRI --> SCH{Scheme spec or SDK scheme dir?}
    SCH -->|scheme name exists nowhere| NEW[new-scheme]
    NEW --> FLOWQ{Spec leans on exact / upto?}
    FLOWQ -->|yes, hint| FOLD[Ask: a payment flow of exact or upto instead?]
    FLOWQ --> ERIK[[Erik: brand-new scheme]]
    FOLD --> ERIK
    SCH -->|existing scheme, new network| BIND[scheme-binding]
    BIND --> HARD[[Core may merge after an AI hardening pass]]
    HARD -.->|AI unsure| CPE[[Carson, Phil, Erik]]
    SCH -->|existing binding plus a variant| VAR[scheme-variant]
    VAR --> CORE[["Core decides"]]

    TRI --> SPEC{Changes an existing spec?}
    SPEC -->|yes| UPD[spec-update / core-spec: normative lines counted, area owners named]
    UPD --> CORE
    UPD -.->|if breaking| BRK
    BRK --> TSC[["TSC or the code owners of that area, e.g. EVM"]]

    TRI --> EXT{Touches an extension?}
    EXT -->|name not on main| NEWEXT[new-extension]
    NEWEXT --> EXTR[[Core: review like a spec, justify maintenance, dedupe overlaps]]
    EXT -->|existing extension| EXTCH[extension]
    EXTCH --> CORE

    TRI --> SDK{New top-level language dir?}
    SDK -->|yes| NSDK[new-sdk]
    NSDK --> TSCSDK[["TSC: needs a code owner of good reputation. Reply: thanks, escalated to the TSC"]]

    TRI --> CO{CODEOWNERS changed?}
    CO -->|new team, or owner without commits| OWN[[Check: network foundation or long-term contributor, never a first-timer]]

    TRI --> DEP{Adds a runtime dependency?}
    DEP -->|chain library in core / extensions / http / mcp| BLOAT[shared-chain-dep: every user pulls it in]
    BLOAT --> CORE

    TRI --> LST{Edits a docs/dev-tools listing?}
    LST -->|facilitator| FAC[listing-facilitator: form basics + /supported probe]
    FAC --> FACQ{"Does /supported answer with kinds and signers?"}
    FACQ -->|yes| ACT[Check signer activity onchain: manual for now]
    FACQ -->|no| KEY[API key, IP limit or down: ask the submitter]
    LST -->|extension / SDK| LSTR[Duplicate or removed rows flagged]

    TRI --> OVL{Shares a key with another PR or issue?}
    OVL -->|yes| GRP[overlap: compare, pick one, close or merge the rest]
```

### Issues

```mermaid
flowchart TD
    I([Open issue]) --> BOT{Opened by a bot?}
    BOT -->|SDK drift| AUTO[automated]
    BOT -->|no| BUG{Bug title or label, or failure words?}
    BUG -->|yes, and not an explicit proposal| B[issue-bug]
    BUG -->|no| PROP{Proposes or asks for something?}
    PROP -->|scheme or binding| SP[scheme-proposal]
    SP -->|scheme name exists nowhere| ERIK[[Erik: brand-new scheme idea]]
    SP -->|existing scheme, new network| BINDK[binding key: matched to PRs adding that binding]
    PROP -->|asset transfer method| FP[flow-proposal]
    FP --> CORE[["Core decides"]]
    PROP -->|extension| EP[extension-proposal]
    EP --> EXTR[[Core: check overlaps and maintenance cost]]
    PROP -->|SDK in another language| SR[sdk-request]
    SR --> TSC[[TSC: needs a code owner]]
    I --> OTHER[Also: spec-question, facilitator, showcase, stale]
    I --> FIX{An open PR says it closes it?}
    FIX -->|one| HP[has-open-pr]
    FIX -->|several| SAME[overlap: PRs racing for the same issue]
```

### Overlap groups

Two items land in one group when they share a key:

| Key | Built from | Example (2026-12-14) |
|---|---|---|
| same issue | two or more open PRs say "fixes / closes / resolves #N" | #4269 and #4270 both close #4258 |
| scheme × network binding | a new `scheme_<s>_<net>.md` or a new SDK `<chain>/<scheme>/` dir not on main; issues whose title proposes that scheme on that network | upto on Stellar: #3134, #3781, #3859, #4436 and issue #3097 |
| new scheme / new extension / new SDK language | the normalized name | delivery-receipt: #3783, #4199, #4298 |
| listing entry | the normalized product name of an added row | CryptoAPIs facilitator: #3075 and #4221 |
| topic | a topic word (receipt, escrow, discovery, …) in the title of an extension or scheme proposal | 15 clusters |
| same extension | two or more PRs changing the same existing extension | bazaar, offer-receipt, sign-in-with-x |
| similar title | Jaccard ≥ 0.5 over content words, at least 3 shared: a hint, not a verdict | #3081 / #3082 (identical titles) |

## Triage tags

Rules live in `src/triage/classify.ts`; word lists, paths and thresholds in `triage.config.ts`. That file is kept apart from `pr-checks.config.ts` so tuning the triage does not invalidate the cached check results.

```bash
npx tsx src/triage.ts            # all open PRs and issues (~1 min, most of it fetching PR heads)
npx tsx src/triage.ts --probe    # also GET <facilitator>/supported for facilitator listing PRs (cached a day)
npx tsx src/triage.ts --offline  # reuse the last PR / issue lists, fetch nothing
npx tsx src/triage.ts --pr 3679  # only these PRs (issues still listed)
```

It needs no builds: it reads the changed files and their added / removed lines from this tool's clone (PR heads are fetched as `refs/x402-pr-checks/pr/N`) and compares them with `origin/main`. When `out/open-prs/prs/N/report.json` exists for the PR's current head commit, its check labels are merged in.

### On PRs

| Tag | Fires when | Route |
|---|---|---|
| `new-scheme` | a new `specs/schemes/<scheme>/` directory, a spec file naming a scheme that exists nowhere, or a new SDK scheme directory with an unknown name. A hint counts how often the spec mentions exact / upto. | Erik |
| `scheme-binding` | a new `scheme_<scheme>_<network>.md` for a scheme that exists. Flags a suffix that is no known network name (`txid`, `cards`, `transaction_proof`: probably a method, not a chain). | core, after AI hardening |
| `scheme-variant` | the suffix is a known network plus more (`exact_evm_shielded`, `batch_settlement_svm_conversation_budget`): a payment flow inside an existing binding | core's call |
| `spec-update`, `core-spec` | an existing spec file (not README / CONTRIBUTING / templates) is changed or removed. Counts changed MUST / SHALL lines and names the file's CODEOWNERS team. `core-spec`: the protocol spec or a transport spec. | core; breaking → TSC / owners |
| `extension`, `new-extension` | touches `specs/extensions/`, an SDK extension directory or `docs/extensions/`. New only when a spec or SDK file adds a name that is not on main and does not extend an existing one (`bazaar_discovery_conformance` belongs to bazaar). | core |
| `listing-facilitator`, `listing-extension`, `listing-sdk` | a row in `docs/dev-tools/*.md` is added, edited or removed. Names already on main and removed rows are flagged. Facilitator rows get free / API key / account read from the row and PR body; with `--probe`, `GET /supported` is tried. | facilitator: /supported + signers |
| `new-sdk` | files under a new top-level language directory (`rust/`, `php/`, `dotnet/`, `ruby/`, …) | TSC |
| `codeowners` | CODEOWNERS changes; new teams and owners without a commit on main are flagged | core |
| `new-dependency`, `shared-chain-dep` | a runtime dependency is added to an SDK manifest (`package.json` deps / peer / optional, `go.mod`, `pyproject.toml`; `@x402/*` ignored). `shared-chain-dep`: a chain library (viem, @solana/*, @stellar/*, …) in a package every user loads. | core |
| `first-time-contributor` | the author has no commit on the default branch (GitHub contributors API; bots excluded) | |
| `docs-only` | only docs / Markdown outside specs, and no listing | |
| `stale` | no update for 90 days | |
| `overlap` | in an overlap group (similar-title and same-extension groups do not count) | |

### On issues

| Tag | Fires when |
|---|---|
| `issue-bug` | `[Bug]` title or `bug` label; otherwise failure words (fails, throws, cannot, rejects, …) unless the title is an explicit proposal |
| `scheme-proposal` | proposes something and names a scheme or binding. A backticked unknown scheme name becomes a "new scheme idea" for Erik. |
| `flow-proposal` | proposes an asset transfer method in an existing scheme |
| `extension-proposal` | proposes an extension; backticked names not on main become overlap keys |
| `spec-question`, `facilitator`, `sdk-request`, `showcase`, `automated` | title patterns in `triage.config.ts → issueKinds` |
| `has-open-pr` | an open PR says it closes it; mere mentions are listed as info |
| `stale`, `overlap` | as for PRs |

### Facilitator probe (`--probe`)

For each facilitator listing PR it collects URLs from the added row and the PR body, skipping GitHub, docs and explorer links. It tries up to six `/supported` candidates: URLs that already end in `/supported`, the URL plus `/supported` when it looks like a facilitator endpoint, then the origin plus `/supported` and `/facilitator/supported`. The first answer with a `kinds` array counts. It reports kinds, schemes, x402 versions, networks and signers. It flags a `/supported` without signers (activity can't be checked) and a listing with no working endpoint (down, API key, IP limit). Plain GETs with no credentials, cached for a day in `out/triage/probe-cache.json`.

### Output

In `out/triage/`:

- `report.html`: no external assets. Tabs for PRs, issues and overlap groups; tiles filter by tag; each item shows its route, findings with file links, and the items it overlaps with.
- `triage.md`: tag counts and every overlap group.
- `triage.json`: everything, per item.
- `labels.tsv`: one line per item: kind, number, labels.

## Validation (2026-12-14)

Run against 539 open PRs and 457 open issues. Precision was checked by reading the hits; recall by comparing with earlier hand-made lists and by sampling untagged items.

- **`new-scheme` (13), `new-sdk` (4), `codeowners` (2), `shared-chain-dep` (1): every hit read by hand, all correct.** The first pass missed two schemes: #1302 puts `scheme_deferred_dhali.md` in the exact directory, and #1956 adds a `shielded` scheme only in the EVM SDK. Both are covered now (the batch inventory check also had #1956).
- **`scheme-binding` (37): all read by hand.** Four earlier hits were variants of an existing binding (now `scheme-variant`). Three suffixes are not network names (`txid`, `transaction_proof`, `cards`), and the finding now says so. Against the hand-made list of spec-only bindings in `out/SIMILAR_TO_PR_1177_OPEN.md`, every new-file binding is tagged. Rewrites of existing binding specs, such as Sui #2615 and #3081, correctly come out as `spec-update`.
- **`new-extension` (50):** two false positives fixed. #3298 adds a companion file to bazaar, and #1338 only adds a docs page for a scheme.
- **Listings:** the removed-row check found a real problem. #3679 adds one row but deletes eight others and Circle from the facilitator list.
- **Facilitator probe:** 22 of 28 listing PRs answered `/supported`. Spot-checked against what the PR bodies claim, for example #4704: exact on eip155:8453.
- **Issues:** the first pass tagged 6 bug reports as scheme proposals and 6 as extension proposals ("Stellar exact scheme rejects …"). Bugs now win unless the title is an explicit proposal, and asset transfer method proposals have their own tag. In a random sample of 40 untagged issues, the only missed proposal was #2822, a transfer-method idea phrased without a proposal word.
- **Overlap groups:** all 5 same-issue groups and all 14 binding groups were checked. The Stellar upto group matches the earlier manual finding of four competing PRs. Similar-title pairs are hints; several are a PR and the issue it implements, which is expected.
- **Unit tests:** `npx vitest run` covers each rule above, including the regressions found here.

Not automated, by design or for now: whether a new scheme is "just a payment flow" and whether a spec change is breaking are judgment calls. The tool gives hints (exact / upto mention counts, normative line counts), not verdicts. Signer activity onchain is not measured. A code owner's reputation is reduced to "has commits on main".

## Checks

| Check | Label | What it does ||---|---|---|
| Wire format | `wire-breaking` → label `breaking-wire` | Exports the wire types to JSON Schema at the PR's merge base and at the head, then diffs them. Covered: the Zod schemas in `@x402/core` and SIWx (`z.toJSONSchema`), TS payload / requirements / extra / authorization types (the TypeScript compiler API, no build needed), Go structs with `json:` tags (`gotools/wireschema`), and Python pydantic models (`model_json_schema`). The SDK exporters only run when the PR touches that SDK. It also collects the payment header names (`PAYMENT-SIGNATURE`, `X-PAYMENT`, …) per source group (spec, TS, Go, Python) and flags a header that is removed or renamed. | A wire change of any severity in a PR that changes nothing under `specs/` also gets `spec-drift` (finding `wire-change-without-spec`, review).
| API | `api-breaking` → label `breaking-api` | For each SDK the PR touches: TypeScript with API Extractor (it emits the type declarations of the changed packages and reports each `exports` entry point; see below), Go with `apidiff -m` over the whole module, and Python with griffe, which loads the sources statically. A changed TypeScript signature only counts as breaking when the compiler says so (see below). |
| Signing | `touches-signing` | Flags a changed source file when its path is signing code (`signers/`, `*verify*`, `*permit*`, `*eip712*`, contracts, …) or when its added or removed lines mention signing primitives (`signTypedData`, `ecrecover`, `ed25519`, `transferWithAuthorization`, …). |
| New schemes / mechanisms | `new-scheme`, `new-mechanism` | `new-scheme` fires on a scheme name that didn't exist anywhere before: a new `specs/schemes/<scheme>/` directory, or a new scheme directory in an SDK, meaning a directory that holds at least two of `client` / `server` / `facilitator`. `new-mechanism` fires on a scheme coming to a chain where it wasn't before. That can be a new chain package in an SDK (`mechanisms/<chain>`), a new `scheme_<scheme>_<network>.md` spec, or a new `<chain>/<scheme>` implementation in TS, Go or Python. A removed scheme or mechanism is reported as breaking. |

Every finding has a severity:- **breaking**: something that worked before is now rejected or gone. This is what sets the label.
- **review**: it only breaks older peers once the new thing is used, for example a new enum value, a widened type, a field made optional, or a new required member on an interface. The signing check reports only this level, and its label fires on it.
- **info**: purely additive changes.

### Markdown-only PRs

A PR that changes only Markdown or MDX files cannot change a public API, so the API checks (TypeScript, Go, Python) do not run on it. Those are the ones that build or load SDK code. Every other check still runs: inventory and wire read the spec Markdown (new scheme specs, header names), and signing is cheap. Both names of a renamed file count, so moving a `.ts` file to `.md` is not Markdown-only. `--force` runs the API checks anyway. The rule lives in `src/lib/docs-only.ts`; 259 of the 539 open PRs on 2026-12-15 are Markdown-only.

### TypeScript API check

For each changed package, the check needs its type declarations at the merge base and at the head. It used to run the package's real build (`tsup`, which bundles the declarations) on both sides, one after the other, and then started one API Extractor process per `exports` entry point. On #4714 (`@x402/svm`, 13 entry points) that took 71 s: 39 s of builds, 29 s of API Extractor, 4 s of `pnpm install`.

It now works like this:

1. `pnpm install` for the changed packages and their workspace dependencies, as before.
2. `tsc --emitDeclarationOnly` per package, dependencies first, into the folder the package's `types` point to (`dist/cjs`, or `dist/esm` for `"type": "module"` packages). That takes about 1 to 2 s a package instead of about 20 s. The emit uses the package's own `tsconfig.json`. Two shims make the output match the real build: a `tsup` entry whose output name differs from its source (`file-storage` from `fileStorage.ts`) gets a re-exporting `.d.ts`, and each dependency gets ESM type stubs, so dependents resolve `@x402/core/types` through either condition.
3. Base and head run at the same time.
4. One API Extractor process per package and side handles every entry point. TypeScript loads once, not 13 times.
5. Base reports are cached in `.work/api-ts-cache/`, one file per package. The key covers the package's git tree, the trees of the workspace packages it depends on, the files at the top of `typescript/` (lockfile, shared tsconfig), the build mode and the check's own code. A merge to main that doesn't touch a package keeps its entry valid. The newest four entries per package are kept. `--warm-ts-cache` fills the cache for every published package at `--base` and exits; CI runs it on each push to main.
6. Declarations are emitted in dependency order, with packages that don't depend on each other in parallel. `PR_CHECKS_TSC_NOCHECK=1` passes `--noCheck` to tsc: about 40% faster on a 2-core runner and identical reports for all 25 packages on main, but tsc then no longer reports an unresolved import, which silently becomes `any` instead of falling back to the real build. So it is off by default.
7. API Extractor builds one TypeScript program per package and reuses it for every entry point (`@x402/evm` has 20: 21 s → 4 s). `PR_CHECKS_AE_SHARED=0` turns that off.
8. API Extractor runs at most as many processes at once as there are CPU cores and 1.5 GB slots of memory (`PR_CHECKS_TS_JOBS` overrides). Unbounded, a PR that touches every package started about 40 at once, and a 2-core, 7 GB GitHub runner thrashed past 45 minutes; bounded it takes about 7.

If the fast emit could give different types, the check falls back to the real build on its own and says so in its note. That happens when tsc cannot resolve a module, cannot name an inferred type, or misses an entry point. Type errors that `tsup` emits the same way are tolerated, for example `Crypto` without the DOM lib in `@x402/evm`. `PR_CHECKS_TS_BUILD=full` forces the real build, and `PR_CHECKS_NO_CACHE=1` ignores the base cache.

Validation (2026-12-15): I ran 30 open PRs both ways, covering every published package (core, extensions, mcp, every HTTP adapter including the ESM-only `next` and `paywall`, and every chain mechanism). They gave identical findings in all 30, and none of them needed the fallback. The real build path took 782 s in total, a median of 17 s and at most 89 s. That is already with steps 3 to 5, which apply to both paths. The fast path took 321 s in total, a median of 8 s and at most 22 s. The old code took 71 s on #4714; it now takes 12 s. On the way, the comparison caught two fast-path bugs, which are now fixed and tested: a renamed `tsup` entry, and a dependency's ESM types that could not be resolved. That second one had silently turned imported types into `any`.

### Run on one PR

```bash
pnpm install
GOBIN=$PWD/.tools/bin go install golang.org/x/exp/cmd/apidiff@latest   # Go check
# Python check uses `uvx` (griffe is fetched on demand)

git clone https://github.com/x402-foundation/x402.git repo              # or point --repo at any clone

# A merged PR: compare its commit with its parent
npx tsx src/cli.ts --base 3ca54cb2^ --head 3ca54cb2

# An open PR
git -C repo fetch origin pull/1234/head:pr-1234
npx tsx src/cli.ts --base origin/main --head pr-1234

# Just the fast checks (no builds), about 1 second
npx tsx src/cli.ts --checks wire,signing --base origin/main --head pr-1234
```

Options:

- `--repo PATH`: the x402 clone. The default is `./repo`.
- `--base REF`, `--head REF`: the checks compare `merge-base(base, head)` with `head`, the same as GitHub's "Files changed" tab.
- `--checks wire,api,signing`: which checks to run.
- `--out DIR`: where the reports go, `out/` by default. It gets `report.json` (every finding), `report.md` (the PR comment, with repeats collapsed) and `labels.txt`.
- `--fail-on never|breaking|review`: sets the exit code. The default is `never`, which only labels and comments. The exit code is 3 when a check itself errored.
- `--keep-worktrees`: keep `.work/base` and `.work/head` for debugging.
- `--force`: run the API checks on a Markdown-only PR too.

The API check creates detached git worktrees in the repo it is pointed at, under `.work/`. It runs `pnpm install` and emits declarations there (or builds, see above) and removes them afterwards. The check never writes anything else to the repo.

### All open code PRs → HTML report

```bash
npx tsx src/batch.ts                 # wire + signing + Go/Python API on every relevant open PR (~15 min cold)
npx tsx src/batch.ts --with-ts       # also the TypeScript API check (about 155 open PRs touch a published TS package, at roughly 5 to 20 s each: about half an hour cold, where it used to take hours)
npx tsx src/batch.ts --pr 1035,4640  # just these PRs
npx tsx src/batch.ts --html-only     # rebuild the page from cached results
```

`gh pr list` reads the open PRs (read-only). A PR counts as relevant when it touches `typescript/packages` (not legacy), `go/`, `python/x402/`, `specs/` or `contracts/` (`pr-checks.config.ts → batch`). The PR heads are fetched into this tool's clone as `refs/x402-pr-checks/pr/N`. Each PR gets its own `out/open-prs/prs/N/` with `report.json`, `report.md` and `meta.json`. Results are cached by PR head commit and check set, so a re-run only redoes PRs that were pushed to since.

The page is written to `out/open-prs/report.html` and needs no external assets. It has summary tiles that also work as filters (wire / API / signing / no label / errors), search over titles, authors, files and symbols, toggles to hide drafts or PRs with nothing to report, sorting, and expandable findings per PR.

The batch cache key covers the check code and `pr-checks.config.ts`, but not the report page, the batch driver or the triage code, so changing those does not force a re-run.

### Running on every new PR (GitHub Actions)

The checker is meant to be vendored into the x402 repo at `scripts/pr-checks` (next to `scripts/payment-channels-codegen`, which also has its own `pnpm-lock.yaml`). Vendored, `--repo` defaults to the enclosing x402 checkout (a `./repo` clone still wins when it exists), the signing check ignores `scripts/pr-checks/**` (its keyword lists would flag it), and `.gitignore` keeps `node_modules/`, `.work/`, `.tools/`, `out/` and `repo/` out of git. Copy the folder without those.

The two workflows are `.github/workflows/pr-checks.yml` and `pr-checks-label.yml` (in the standalone tool: `ci/`):

- `x402-pr-checks.yml` runs on `pull_request` (opened, synchronize, reopened, ready_for_review). It checks out the PR head, and the checker itself from the base commit (a sparse checkout of `scripts/pr-checks`), so a PR that edits the checker cannot change how it is checked. It installs the checker, runs `src/cli.ts`, writes `report.md` to the job summary, and uploads `report.md`, `labels.txt` and the PR number as an artifact. It runs the PR's code (pnpm install, tsc, and `tsup` on a fallback), so it has a read-only token and no secrets. On a push to main that touches `typescript/` or the checker, its `warm-cache` job builds the base-side API reports for every package that changed and saves them, together with the pnpm store, with `actions/cache`. Caches saved on main are visible to every PR, so a PR usually analyzes only its own side (#4512, which changes every package: about 7 minutes cold). While the base branch has no checker yet (the PR that adds it), the job does nothing.
- `x402-pr-checks-label.yml` sets the labels and comments with a write token, so it works on PRs from forks too. It never checks out or runs PR code, only `src/ci/label.ts` from the default branch. It replaces the repo's `labeler.yml` workflow (actions/labeler plus the verified-commits job) and `.github/labeler.yml`:
  - On `pull_request_target` (opened, reopened, synchronize) it sets the area labels from the PR's changed files, as GitHub lists them, and removes those that no longer match, like `sync-labels`. It also runs the commit-signing check: while any commit is unverified, the PR gets the `unverified` label and the same sticky comment as before, and the job fails.
  - On `workflow_run`, after the analyze workflow, it sets the check labels and the report comment from the artifact. The artifact is untrusted, so the PR number must have the run's head commit, only names from `config.labels.checks` become labels, and the comment must start with the `<!-- x402-pr-checks -->` marker.

#### Labels

All label rules are in `pr-checks.config.ts → labels`:

| Label | Set when |
|---|---|
| `typescript`, `go`, `python`, `java` | a file of that language changed |
| one per network (`evm`, `svm`, `stellar`, …) | that network's mechanism or signer code, or a `scheme_*_<network>.md` spec, changed. The networks come from the base branch (`.github/labeler-networks.json` plus every mechanism folder), never from the PR, so a PR cannot create labels. |
| `legacy`, `examples`, `specs`, `docs`, `website`, `ci` | files changed under that area |
| `needs-rebase` | the PR has merge conflicts with its base. The author gets an @mention comment that maintainers won't review it and the checks can't run until it's rebased; label and comment go away once it merges cleanly. Set per PR on every push to it, and for all open PRs on every push to `main` (`--stage rebase`) |
| `breaking-wire` | the wire format changed so that other implementations (SDKs, facilitators) can no longer read it: needs a spec change and coordination |
| `breaking-api` | an SDK user's code written for the old version no longer compiles: needs a major version |
| `spec-drift` | the wire check found any change, an added optional field too, and the PR changes no file under `specs/`. New types are not counted for a network or extension that already has a spec (a new implementation of a specified binding). |
| `touches-signing`, `new-scheme`, `new-mechanism` | from the checks, as above |
| `unverified` | a commit of the PR is not verified |

Compared to the old `.github/labeler.yml`, two labels were merged away on 2026-12-15: `sdk` came with a language label on almost every PR, and `ecosystem` is part of `website`. Java is not legacy any more, so `java/` no longer gets `legacy`. `wire-breaking` and `api-breaking` became `breaking` and on 2026-12-16 were split again into `breaking-wire` and `breaking-api`, to say who a break hurts. Two check names that map to the same label in `labels.checks` are merged, so a merge is a one-line change.

Checked against GitHub: on 454 open PRs that actions/labeler had labeled, the same rules gave the same area labels on 419. The 35 others I looked at were PRs last labeled before network labels (or the `base` network) were added, or pushed since my file list was fetched. `--dry-run` only reads from GitHub and prints what it would change:

```bash
npx tsx src/ci/label.ts --stage paths --pr 4630 --dry-run
npx tsx src/ci/label.ts --stage checks --artifact out --head-sha <sha> --dry-run
```

The triage tags are not part of the per-PR workflow: they compare a PR with all other open PRs and issues and run as a batch (`src/triage.ts`).

### Timing (measured on real PRs)

| PR | Changed | Wall time | Result |
|---|---|---|---|
| #3285 `fix(core): validate CAIP-2 network syntax` | core schemas | 1 s (wire + signing) | `wire-breaking`: a `pattern` was added to every `network` field (8 places, collapsed into one line) |
| #2200 `feat: add service metadata on resource` | core schemas | 1 s (wire + signing) | no label: 15 info findings for the new optional `serviceName`, `tags` and `iconUrl` |
| #4714 `fix(svm): match payTo when discovering batch-settlement chan…` | @x402/svm, 13 entry points | 71 s before 2026-12-15, 12 s now | no label |
| #4397 | core + express, fastify, hono, next | 89 s with the real build, 22 s now | `api-breaking` (12 findings, same either way) |
| #4571 `fix(ts/go/py): isolate unclaimable batch-settlement channels` | TS + Go + Py | about 2 min | `api-breaking`: Go `SettleError` is no longer comparable. Also `touches-signing` |

Before 2026-12-15 most of that time was the real build of the changed TS packages, run twice; see "TypeScript API check" for the faster path. Go is about 2 seconds and Python about 1 second.

### When a TypeScript change counts as breaking

API Extractor's report is diffed as text, so any changed line in a
declaration shows up. On 2026-12-15 that put 23 PRs under "breaking" for
changes such as an added optional parameter (#3775) or a new generic
parameter with a default (#4630).

With `PR_CHECKS_TS_COMPAT=1` (off by default: every changed signature keeps counting as breaking) every changed declaration goes to the compiler
(`scripts/api-compat.ts`): API Extractor also writes each entry point's
declarations rolled up into one file, for base and head, and a generated file
checks that code written against the old declarations still compiles against
the new ones:

| Declaration | Compatible when |
|---|---|
| function, const | the new one can be used where the old one was (accepts every old argument list, returns what the old returned) |
| class | its public members as above, and the new constructor accepts the old arguments |
| interface, type | assignable both ways |

Private members are ignored and generics get `any`. A compatible change is
reported as `signature-changed-compatible` (info, no label); an incompatible
one keeps `signature-changed` (breaking) with the compiler's reason. Removed
exports and entry points are breaking without asking. When the declarations
can't be rolled up, the text verdict stays.

## Security: the checks run PR code

The wire check imports the PR's Zod schemas and pydantic models (and `uvx`
installs the dependencies its `pyproject.toml` names); a TypeScript fallback
runs the PR's `tsup.config.ts`. So a PR author can run code wherever the
checks run.

**In CI** the analyze workflow (`pull_request`) has no secrets (it uses none,
and forks get none anyway) and a read-only token; `persist-credentials: false`.
The worst a PR can do there is lie in its own artifact. The label workflow,
which has the write token, never runs PR code, and:
- takes only label names from the config's fixed list, and only for the PR
  and head SHA it was triggered for;
- re-runs signing and inventory itself on the PR's commits (read as git
  objects), so `touches-signing`, `new-scheme` and `new-mechanism` cannot be
  suppressed. `breaking-wire`, `breaking-api` and `spec-drift` still come from the analyze job: a
  PR that tampers with the checker can hide them, so they are a hint for
  reviewers, not a gate;
- breaks `@mentions` in the report comment.

x402's secrets (`NPM_TOKEN`, e2e keys) live in other workflows
(`publish_npm_*`, `e2e_tests`, `update-docs`) and are not reachable from here.

**Locally** `batch.ts` runs every PR in bubblewrap (`--sandbox` on `cli.ts`,
src/lib/sandbox.ts): read-only file system, an empty home (no `~/.ssh`, gh or
npm tokens), cleared environment, own pnpm/uv/Go caches; only `.work/`,
`out/` and the clone are writable, except `.git/config` and `.git/hooks`.
Network stays on (package installs). `--no-sandbox` turns it off with a
warning. The facilitator probe only fetches public https hosts, without
redirects.

## Layout

```
pr-checks.config.ts              check paths, globs, keyword lists: edit this when the repo moves things
triage.config.ts                 triage word lists, listing paths, dependency → chain map, thresholds
src/cli.ts                       runs the checks on one PR, writes the reports, sets the exit code
src/batch.ts                     checks on all open code PRs, cached per head commit
src/triage.ts                    triage of all open PRs and issues, overlap groups, merges batch results
src/html.ts                      the self-contained report page (batch and triage)
src/checks/wire/                 json-schema-diff.ts (the rules), headers.ts, index.ts
src/checks/api/                  ts.ts (declarations + API Extractor, base cache), go.ts (apidiff), python.ts (griffe), api-report-diff.ts
src/checks/signing.ts
src/checks/inventory.ts          new schemes / mechanisms
src/lib/docs-only.ts             Markdown-only PRs skip the API checks
src/lib/labels.ts                label rules (area, network, check labels, sync, signing comment)
src/ci/label.ts                  applies labels and comments on GitHub (--dry-run reads only)
src/lib/default-repo.ts          --repo default: ./repo, else the x402 repo the tool is vendored in
src/triage/facts.ts              what exists on main: schemes, bindings, extensions, CODEOWNERS, listings
src/triage/classify.ts           tag and routing rules for PRs and issues
src/triage/overlap.ts            overlap groups and similar titles
src/triage/deps.ts               added runtime dependencies per SDK manifest
src/triage/facilitator-probe.ts  GET /supported, cached
scripts/                         child processes: Zod / TS type / pydantic export, API Extractor (--json: all entry points at once), griffe
../../.github/workflows/pr-checks.yml       workflow 1/2: analyze on pull_request (runs PR code, read-only token)
../../.github/workflows/pr-checks-label.yml workflow 2/2: area labels, commit signing, check labels, comments (write token, no PR code)
test/checks.test.ts              unit tests for the check rules
test/triage.test.ts              unit tests for the triage rules (npx vitest run)
test/labels.test.ts              label rules
test/docs-only.test.ts           Markdown-only skip, TS declaration helpers
```

## Known limits

- Wire check coverage:
  - Python mechanism types (`mechanisms/*/types.py`) are dataclasses serialized by hand-written `to_dict()`, so their wire names can't be read statically. Only the pydantic models (core schemas and extensions) are covered.
  - TS types are picked by name, using `pr-checks.config.ts → wire.sdkTypes.typescript.namePattern`. Types that come from external packages (viem, @solana/…) are compared as "any".
  - Go types with their own `MarshalJSON` are skipped, because their fields don't describe the wire.
  - The frozen legacy v1 package is skipped.
- Cross-SDK drift isn't checked yet. Example: the TS `PaymentRequirements.extra` is required, while in Go it is `omitempty`.
- A changed `pattern` or regex is always reported as breaking, because the tool cannot prove the new regex accepts everything the old one did.
- The TS compatibility check instantiates generic types with `any` and compares interfaces and types in both directions (it cannot tell whether users build a value or receive it), so a type that only widens, like `memo?: string` → `string | null`, still counts as breaking. Enums and namespaces keep the text verdict. A class gaining a required abstract member is not seen, since users rarely subclass.
- apidiff reports types that moved behind an alias as `changed from T to T`. Those are downgraded to review.
- The signing check is a heuristic for routing reviews, not a verdict. Tune `pr-checks.config.ts → signing` if it is too noisy.
- Triage reads titles and file paths, not meaning. Issue tags come from title patterns, so an unusually phrased issue can be missed or mis-tagged. Use the tags to sort, not to decide.
- Overlap by topic word is coarse on purpose: "receipt" groups several distinct receipt proposals so someone can compare them.
- `first-time-contributor` relies on the contributors API, which only knows commits on the default branch that are linked to a GitHub account.
