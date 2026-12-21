/**
 * Child process: run API Extractor on one built .d.ts entry point and print
 * the resulting API report (.api.md) to stdout.
 *
 *   tsx scripts/api-report.ts <packageDir> <entry.d.ts>
 *   tsx scripts/api-report.ts --json <packageDir> <entry.d.ts>...
 *
 * With --json it runs every entry point of the package in this one process
 * (API Extractor and TypeScript load once, about 1 s, instead of once per
 * entry) and prints {"<entry>": {"report": "…", "dts": "…"} | {"error": "…"}}.
 * "dts" is the entry's rolled-up declarations (one module), used by
 * scripts/api-compat.ts to ask the compiler whether a change is compatible.
 *
 * Kept out of process because API Extractor loads its own TypeScript compiler
 * and holds a lot of memory per package.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompilerState, Extractor, ExtractorConfig, type IConfigFile } from "@microsoft/api-extractor";

const argv = process.argv.slice(2);
const json = argv[0] === "--json";
const [pkgDir, ...entries] = (json ? argv.slice(1) : argv).map(p => path.resolve(p));
if (!pkgDir || !entries.length || (!json && entries.length > 1)) {
  console.error("usage: api-report.ts [--json] <packageDir> <entry.d.ts>...");
  process.exit(2);
}

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * One TypeScript program for all entry points of the package: building it is
 * most of API Extractor's time, and every entry point would otherwise build
 * its own (@x402/evm has 20). PR_CHECKS_AE_SHARED=0 turns this off.
 */
let shared: CompilerState | undefined;
const SHARE = process.env.PR_CHECKS_AE_SHARED !== "0" && entries.length > 1;

function report(entry: string): { report?: string; dts?: string; error?: string } {
  const out = mkdtempSync(path.join(tmpdir(), "x402-api-"));
  try {
    const configObject: IConfigFile = {
      projectFolder: pkgDir,
      mainEntryPointFilePath: entry,
      bundledPackages: [],
      compiler: {
        overrideTsconfig: {
          compilerOptions: {
            target: "es2022",
            module: "nodenext",
            moduleResolution: "nodenext",
            lib: ["es2022", "dom"],
            // Node globals (Buffer, …) show up in public signatures; fall back to this tool's @types/node.
            types: ["node"],
            typeRoots: [path.join(pkgDir, "node_modules", "@types"), path.join(toolRoot, "node_modules", "@types")],
            skipLibCheck: true,
            strict: true,
          },
          files: SHARE ? entries : [entry],
        },
      },
      apiReport: { enabled: true, reportFolder: out, reportTempFolder: out, reportFileName: "api" },
      docModel: { enabled: false },
      dtsRollup: { enabled: true, untrimmedFilePath: path.join(out, "rollup.d.ts") },
      tsdocMetadata: { enabled: false },
      messages: {
        compilerMessageReporting: { default: { logLevel: "none" as any } },
        extractorMessageReporting: { default: { logLevel: "none" as any } },
        tsdocMessageReporting: { default: { logLevel: "none" as any } },
      },
    };
    const cfg = ExtractorConfig.prepare({ configObject, configObjectFullPath: undefined, packageJsonFullPath: path.join(pkgDir, "package.json") });
    const errors: string[] = [];
    let result: ReturnType<typeof Extractor.invoke>;
    try {
      if (SHARE && !shared) shared = CompilerState.create(cfg, { additionalEntryPoints: entries });
      result = Extractor.invoke(cfg, {
        ...(shared ? { compilerState: shared } : {}),
        localBuild: true,
        showVerboseMessages: false,
        messageCallback: msg => {
          if (msg.logLevel === ("error" as any)) errors.push(msg.text);
          msg.handled = true;
        },
      });
    } catch (e) {
      return { error: `API Extractor crashed: ${e instanceof Error ? e.message : String(e)}` };
    }
    const file = readdirSync(out).find(f => f.endsWith(".api.md"));
    if (!file) return { error: `API Extractor produced no report (succeeded=${result.succeeded}): ${errors.slice(0, 3).join(" | ")}` };
    const rollup = path.join(out, "rollup.d.ts");
    return { report: readFileSync(path.join(out, file), "utf8"), dts: existsSync(rollup) ? readFileSync(rollup, "utf8") : undefined };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (json) {
  const res: Record<string, { report?: string; dts?: string; error?: string }> = {};
  for (const e of entries) res[e] = report(e);
  process.stdout.write(JSON.stringify(res));
} else {
  const r = report(entries[0]);
  if (r.error) {
    console.error(r.error);
    process.exit(1);
  }
  process.stdout.write(r.report!);
}
