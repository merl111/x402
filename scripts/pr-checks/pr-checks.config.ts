/**
 * What the checks look at. Paths are relative to the x402 repository root.
 * Edit this file when the repo layout changes; the check code is generic.
 */

export interface SchemaModule {
  /** Label used in findings, e.g. "core". */
  name: string;
  /** Directory copied next to this tool so `zod` resolves from the tool's node_modules. */
  srcDir: string;
  /** Module (inside srcDir) whose exported Zod schemas are the wire contract. */
  entry: string;
}

export interface GoModule {
  /** Directory containing go.mod. */
  dir: string;
}

export interface PythonPackage {
  /** Directory to put on the search path. */
  searchPath: string;
  /** Importable package name. */
  name: string;
}

export const config = {
  /** batch.ts: an open PR is "relevant" when it changes a path matching one of these. */
  batch: {
    repoSlug: "x402-foundation/x402",
    relevantPaths: [
      "^typescript/packages/(?!legacy/)",
      "^go/(?!legacy/)",
      "^python/x402/",
      "^specs/",
      "^contracts/",
    ],
  },

  wire: {
    schemaModules: [
      { name: "core", srcDir: "typescript/packages/core/src", entry: "schemas/index.ts" },
      { name: "siwx", srcDir: "typescript/packages/extensions/src", entry: "sign-in-with-x/types.ts" },
      // The frozen legacy v1 package is left out: its schema modules import viem and @solana/kit.
    ] satisfies SchemaModule[],
    /**
     * Wire types outside Zod, exported per SDK to JSON Schema and run through
     * the same differ. Each runs only when the PR changes files it reads.
     */
    sdkTypes: {
      /** TS interfaces / type aliases read with the TypeScript compiler API (no build). */
      typescript: {
        globs: [
          "typescript/packages/core/src/types/**",
          "typescript/packages/mechanisms/*/src/**/types.ts",
          "typescript/packages/mechanisms/*/src/types.ts",
          "typescript/packages/extensions/src/**/types.ts",
          // Role-specific types (client state, server config, facilitator internals) are not wire messages.
          "!**/src/*/{client,server,facilitator}/**",
          "!**/src/{client,server,facilitator}/**",
        ],
        /** Only type names that look like wire messages. */
        namePattern: "(Payload|Requirements|Required|Response|Extra|Authorization|Witness|Voucher|Claim|Terms|Proof|Info|Envelope)(V\\d+)?$",
        excludePattern: "(Signer|Config|Context|Hook|Store|Storage|Manager|Reader|Options)",
      },
      /** Go structs with json tags (gotools/wireschema), packages of the Go module. */
      go: { moduleDir: "go", patterns: ["./..."], triggers: ["go/**/*.go"] },
      /**
       * Pydantic models (model_json_schema). The mechanism types are dataclasses
       * serialized by hand-written to_dict(), so they cannot be read statically.
       */
      python: {
        searchPath: "python",
        package: "x402",
        globs: ["x402/schemas/*.py", "x402/extensions/*/types.py", "x402/mechanisms/*/types.py", "x402/mechanisms/*/*/types.py"],
        extras: ["evm", "svm", "extensions", "tvm", "cardano"],
        triggers: ["python/x402/**/*.py"],
      },
    },
    /**
     * Where to look for HTTP header names. A header that disappears from any
     * of these groups is a wire break. Test files are excluded.
     */
    headerSources: {
      spec: ["specs/**/*.md"],
      typescript: ["typescript/packages/core/src/**", "typescript/packages/http/**/src/**"],
      go: ["go/**/*.go"],
      python: ["python/x402/**/*.py"],
    } as Record<string, string[]>,
    headerExcludes: [
      "**/test/**",
      "**/tests/**",
      "**/*_test.go",
      "**/*.test.ts",
      "**/*.spec.ts",
      "**/test_*.py",
      "**/legacy/**",
    ],
    /** Matches header names quoted with ", ' or ` in code and specs. */
    headerPattern: "[\"'`](X-)?PAYMENT(-[A-Za-z0-9]+)*[\"'`]",
  },

  api: {
    /** TS packages are discovered from changed files: any dir with a package.json under this root. */
    tsRoot: "typescript",
    /** TS packages never checked (examples, site, frozen legacy). */
    tsIgnore: ["typescript/site", "typescript/packages/legacy/**", "examples/**", "scripts/pr-checks/**"],
    goModules: [{ dir: "go" }] satisfies GoModule[],
    pythonPackages: [{ searchPath: "python", name: "x402" }] satisfies PythonPackage[],
  },

  signing: {
    /**
     * A changed file whose path matches is flagged on its own. Keep these narrow:
     * broader areas (facilitators, schemes) are caught by the line patterns below.
     */
    pathGlobs: [
      "**/signers/**",
      "**/signer/**",
      "**/*signer*",
      "**/*signature*",
      "**/*sign*.{ts,go,py,java}",
      "**/*verif*.{ts,go,py,java}",
      "**/*permit*.{ts,go,py,java}",
      "**/*eip712*",
      "**/*eip3009*",
      "**/*erc6492*",
      "contracts/**/*.sol",
    ],
    /** Changed lines (added or removed) matching any of these flag the file. Case-insensitive. */
    linePatterns: [
      "signTypedData",
      "verifyTypedData",
      "hashTypedData",
      "recoverTypedData",
      "recoverAddress",
      "recoverMessageAddress",
      "ecrecover",
      "ecdsa",
      "secp256k1",
      "ed25519",
      "nacl\\.sign",
      "tweetnacl",
      "signMessage",
      "verifyMessage",
      "verifySignature",
      "isValidSignature",
      "erc1271",
      "erc6492",
      "eip712",
      "transferWithAuthorization",
      "receiveWithAuthorization",
      "permit2?\\b",
      "\\bnonce\\b",
      "validAfter|validBefore",
      "signTransaction",
      "partialSign|addSignature",
      "crypto\\.(sign|verify)",
      "\\bsign(ed|er|ature)?\\s*\\(",
      "\\bverify\\s*\\(",
      // camelCase or snake_case names built on signature / signed, and Solana's sigVerify.
      "sigVerify",
      "[a-z]signatures?\\b",
      "\\bsignatures?_[a-z]",
      "\\bsigned_?[a-z]",
      "authori[sz]edSigner",
    ],
    /** Changed files matching these are never flagged (tests, docs, fixtures). */
    ignoreGlobs: [
      "**/test/**",
      "**/tests/**",
      "**/__tests__/**",
      "**/*.test.ts",
      "**/*.spec.ts",
      "**/*_test.go",
      "**/test_*.py",
      "**/*.md",
      "**/*.mdx",
      "**/CHANGELOG*",
      "**/changelog.d/**",
      "**/.changeset/**",
      // This checker, vendored at scripts/pr-checks: its own keyword lists would flag it.
      "scripts/pr-checks/**",
      "examples/**",
      "e2e/**",
      "docs/**",
    ],
  },

  /**
   * Labels set on a PR (src/ci/label.ts). Replaces the x402 repo's
   * actions/labeler workflow and its commit-signing check.
   */
  labels: {
    /**
     * Area labels from changed paths (a label applies when any changed file
     * matches any of its globs, dot files included). Synced: a label whose
     * globs no longer match is removed.
     */
    paths: {
      typescript: ["typescript/**/*.ts", "typescript/**/*.tsx"],
      python: ["python/**/*.py"],
      go: ["go/**/*.go"],
      java: ["java/**/*.java"],
      legacy: [
        "typescript/packages/legacy/**",
        "python/legacy/**",
        "go/legacy/**",
        "examples/typescript/legacy/**",
        "examples/python/legacy/**",
      ],
      examples: ["examples/**"],
      specs: ["specs/**"],
      docs: ["docs/**"],
      // Includes the ecosystem partner listings.
      website: ["typescript/site/**"],
      ci: [".github/**"],
    } as Record<string, string[]>,
    /**
     * One label per network. The networks are read from the base branch:
     * `networksFile` (the repo's list, kept for networks without SDK code yet)
     * plus every mechanism directory below. Never from the PR itself, so a PR
     * cannot create labels.
     */
    networksFile: ".github/labeler-networks.json",
    networkDirs: ["typescript/packages/mechanisms", "go/mechanisms", "python/x402/mechanisms"],
    networkPaths: [
      "typescript/packages/mechanisms/{n}/**",
      "go/mechanisms/{n}/**",
      "go/signers/{n}/**",
      "python/x402/mechanisms/{n}/**",
      "specs/schemes/**/scheme_*_{n}.md",
    ],
    /**
     * Check labels as the checks name them -> label on the PR. Merging two
     * labels is a matter of giving them the same target here.
     */
    checks: {
      // Split by who it hurts: other implementations (wire) or SDK users (API).
      "wire-breaking": "breaking-wire",
      "api-breaking": "breaking-api",
      // A wire change (even additive) in a PR that does not touch specs/.
      "spec-drift": "spec-drift",
      "touches-signing": "touches-signing",
      "new-scheme": "new-scheme",
      "new-mechanism": "new-mechanism",
    } as Record<string, string>,
    /**
     * Color and description for labels the tool may create. Only used when a
     * label does not exist yet: existing x402 labels keep their color.
     * Red marks what needs a careful look before merge.
     * The first block repeats the colors of x402's existing labels, so the
     * report page shows them and a fresh repo gets the same.
     */
    style: {
      // x402's existing labels
      typescript: { color: "ff7a95" },
      python: { color: "088eb3" },
      go: { color: "81503f" },
      java: { color: "ededed" },
      legacy: { color: "d00fe2", description: "Changes to legacy sdk or examples" },
      examples: { color: "a160e6", description: "Changes to examples" },
      specs: { color: "15a8f6", description: "Spec changes or additions" },
      docs: { color: "ededed" },
      website: { color: "ededed" },
      ci: { color: "ededed" },
      // new: critical (red)
      "breaking-wire": { color: "b60205", description: "Wire format change other implementations cannot read" },
      "breaking-api": { color: "d73a4a", description: "SDK change: code written for the old version no longer compiles" },
      "touches-signing": { color: "d73a4a", description: "Changes signing or payment verification code" },
      // new: needs a look
      "spec-drift": { color: "d93f0b", description: "Wire format changes without a change under specs/" },
      "new-scheme": { color: "5319e7", description: "Adds a new payment scheme" },
      "new-mechanism": { color: "1d76db", description: "Brings an existing scheme to a new chain" },
    } as Record<string, { color: string; description?: string }>,
    /** Network labels (and any label not in `style`), as x402's network labels today. */
    defaultColor: "ededed",
    /**
     * Merge conflicts: label and a comment to the author while the PR cannot
     * be merged into its base. GitHub runs no `pull_request` workflow on such
     * a PR, so the checks wait for the rebase too. The comment goes away once
     * the conflict is resolved.
     */
    needsRebase: {
      label: "needs-rebase",
      color: "fbca04",
      description: "Conflicts with the base branch: rebase before review",
      marker: "<!-- needs-rebase -->",
    },
    /**
     * PRs opened before this file reached the base branch are not swept for
     * conflicts. Not the workflow file: a labeler.yml was there before this tool.
     */
    sinceFile: "scripts/pr-checks/src/ci/label.ts",
    /** Commit signing: label and sticky comment while any PR commit is unverified. */
    unverified: {
      label: "unverified",
      color: "d73a4a",
      description: "Pull request contains unverified commits",
      marker: "<!-- verified-commits-required -->",
      docsUrl: "https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification",
    },
  },
};

export type Config = typeof config;
