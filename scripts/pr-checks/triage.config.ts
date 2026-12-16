/**
 * Triage tags for open PRs and issues (src/triage.ts). Kept apart from
 * pr-checks.config.ts so tuning these does not invalidate the cached results
 * of the heavier wire / API / signing checks.
 *
 * The routing text follows the core-weekly defaults (2026-12-10):
 *   brand-new scheme -> Erik; binding of an existing scheme to a new chain ->
 *   core may merge after AI hardening; update to an existing spec -> core's
 *   call, breaking -> TSC or the area's code owners; new SDK / language -> TSC,
 *   needs a code owner; network code owners never a first-time contributor;
 *   facilitators: does /supported work and are the signers active.
 */
export const triageConfig = {
  /** Directories that hold an SDK. A PR adding files under any other top-level dir named in knownLanguages is a new SDK. */
  sdkLanguageDirs: ["typescript", "go", "python", "java"],
  knownLanguages: [
    "rust", "ruby", "php", "dotnet", "csharp", "kotlin", "swift", "elixir", "dart", "scala", "cpp", "c", "zig",
    "haskell", "clojure", "lua", "perl", "r", "julia", "ocaml", "erlang", "nim", "crystal", "solidity", "move",
    "java", "typescript", "go", "python",
  ],

  /** Regexes whose first group is an extension name. */
  extensionPaths: [
    "^specs/extensions/([^/]+?)(?:\\.vectors)?\\.(?:md|json)$",
    "^typescript/packages/extensions/src/([^/]+)/",
    "^go/extensions/([^/]+)/",
    "^python/x402/extensions/([^/]+)/",
    "^docs/extensions/([^/]+?)\\.mdx?$",
  ],

  /** Docs tables people send listing PRs for. */
  listings: {
    facilitator: "docs/dev-tools/facilitators.md",
    extension: "docs/dev-tools/third-party-extensions.md",
    sdk: "docs/dev-tools/third-party-sdks.md",
  } as Record<string, string>,

  /** SDK manifests whose added runtime dependencies are reported. */
  manifests: ["^typescript/packages/(?!legacy/).+/package\\.json$", "^go/go\\.mod$", "^python/x402/pyproject\\.toml$"],
  /**
   * Manifests every user of the SDK loads. A chain-specific dependency added
   * here pulls that chain's libraries in for everyone (the extensions bloat
   * concern). Python counts only for its base dependencies, not extras.
   */
  sharedManifests: ["^typescript/packages/(core|extensions|mcp|http/[^/]+)/package\\.json$", "^python/x402/pyproject\\.toml$"],
  /** Dependency name → chain family, to spot chain libraries in shared packages. */
  chainDeps: {
    evm: "^(viem|ethers|web3|@ethereumjs/|abitype|permissionless|@coinbase/|eth-|web3\\.py|eth[-_]account|eth-abi|github\\.com/ethereum/go-ethereum)",
    svm: "^(@solana/|@solana-program/|solana|solders|anchorpy|github\\.com/gagliardetto/solana-go|github\\.com/gagliardetto/)",
    stellar: "^(@stellar/|stellar-sdk|github\\.com/stellar/)",
    aptos: "^(@aptos-labs/|aptos-sdk)",
    sui: "^(@mysten/|pysui)",
    near: "^(near-api-js|@near-js/|near-)",
    ton: "^(@ton/|tonweb|tonsdk|pytoniq)",
    xrpl: "^(xrpl)",
    hedera: "^(@hashgraph/|hiero)",
    cardano: "^(@emurgo/|cardano|@meshsdk/|lucid|pycardano)",
    algorand: "^(algosdk|py-algorand-sdk)",
    bitcoin: "^(bitcoinjs|@scure/btc|bitcoinlib)",
  } as Record<string, string>,

  /** Core protocol specs (as opposed to scheme bindings). */
  coreSpecs: ["^specs/x402-specification-v\\d+\\.md$", "^specs/transports-v\\d+/"],

  /** Lines of a spec diff that state a requirement. */
  normativePattern: "\\b(MUST|MUST NOT|SHALL|SHALL NOT|REQUIRED|SHOULD NOT)\\b",

  /** Words in a facilitator row / PR body that answer the form basics. */
  facilitatorBasics: {
    free: ["free", "no fees?", "zero[- ]fee", "fee[- ]free", "gasless", "no charge"],
    paid: ["\\bfee\\b", "fees\\b", "%", "per settlement", "paid tier", "pricing"],
    noKey: ["no api[- ]?keys?", "without an? api[- ]?key", "key[- ]?less", "no auth", "permissionless", "no account", "no sign[- ]?up"],
    key: ["api[- ]?key (is )?required", "requires an? api[- ]?key", "api[- ]?key", "bearer", "authentication required", "console"],
    account: ["account required", "requires an? account", "sign[- ]?up", "register", "console", "dashboard"],
  },

  /** Issue title / body words that classify an issue. Checked in order; several can apply. */
  issueKinds: [
    { tag: "issue-bug", title: "^\\s*\\[?bug\\b|\\bfail(s|ed)?\\b(?!-)|\\berror\\b|\\bbroken\\b|\\bcrash|\\bregression\\b|\\bnot working\\b|\\brejects?\\b|\\brefuses?\\b|\\bstuck\\b|\\bthrows?\\b|\\bcannot\\b|\\bcan't\\b|\\bdoes not\\b|\\bdoesn't\\b|\\bignored\\b|\\bdrops?\\b|\\bdropping\\b|\\bmismatch|\\bwrong\\b|\\bmisleading\\b", label: "bug" },
    { tag: "scheme-proposal", title: "\\bscheme\\b|\\bbinding\\b" },
    { tag: "flow-proposal", title: "transfer[- ]method|assettransfermethod" },
    { tag: "extension-proposal", title: "\\bextension\\b|^\\s*\\[extension proposal\\]" },
    { tag: "spec-question", title: "^\\s*\\[?specs?\\b|\\bspec(ification)?\\b|§" },
    { tag: "facilitator", title: "\\bfacilitators?\\b" },
    { tag: "sdk-request", title: "\\b(sdk|library|client) (for|in) (rust|ruby|php|\\.net|dotnet|c#|kotlin|swift|elixir|dart|scala|c\\+\\+|java)\\b|\\b(rust|ruby|php|dotnet|kotlin|swift|elixir|dart|scala) sdk\\b" },
    { tag: "automated", title: "^SDK drift detected" },
    { tag: "showcase", title: "^\\s*(showcase|field report|demo)\\b|\\b(audit|integration) services\\b" },
  ],

  /** An issue title that proposes or asks for something (as opposed to reporting a problem). */
  proposalPattern: "^\\s*\\[?(feature|proposal|extension proposal|extension|rfc|roadmap|discussion|feature request)\\b|\\bpropos(al|e|es|ing)\\b|\\bfeature request\\b|\\b(extension|profile|add|support|introduc\\w*|new|implementation)\\b",

  /** Words that, besides scheme and network names, say what an item is about. Used for overlap keys. */
  topicWords: [
    "receipt", "refund", "escrow", "subscription", "streaming", "deferred", "intent", "reputation", "discovery",
    "bazaar", "identity", "attestation", "negotiation", "quote", "invoice", "budget", "spend", "delegation",
    "session", "credit", "voucher", "dispute", "arbitration", "sponsor", "gas", "permit2", "erc-8004", "erc-8183",
    "mcp", "a2a", "siwx", "sign-in", "offer", "delivery", "manifest", "payout",
  ],

  /** Common chain names, added to the network slugs found in specs, for matching issue text. */
  networkWords: [
    "evm", "svm", "solana", "base", "ethereum", "polygon", "arbitrum", "optimism", "avalanche", "avm", "algorand",
    "sui", "aptos", "near", "stellar", "ton", "tron", "xrpl", "xahau", "hedera", "cardano", "bitcoin", "lightning",
    "lnbtc", "bip122", "cosmos", "starknet", "hyperliquid", "concordium", "casper", "keeta", "canton", "zcash",
    "radix", "nano", "neo", "galachain", "hive", "celo", "arc", "tempo", "monad", "sei", "kaia", "iota", "mina",
    "filecoin", "polkadot", "kusama", "flow", "icp", "zksync", "linea", "scroll", "mantle", "bnb", "bsc", "pinet",
    "ilp", "interledger", "dhali", "cloudflare",
  ],

  /** Title similarity (Jaccard over content words) at or above this marks two items as possibly the same topic. */
  similarityThreshold: 0.5,
  /** Minimum shared content words for a similarity hint. */
  similarityMinShared: 3,
  /** PR or issue with no update for this many days gets the "stale" tag. */
  staleDays: 90,
};

export type TriageConfig = typeof triageConfig;
