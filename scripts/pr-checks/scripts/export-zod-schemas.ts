/**
 * Child process: import one module and print every exported Zod schema as
 * JSON Schema (draft 2020-12), keyed by export name.
 *
 *   tsx scripts/export-zod-schemas.ts <module.ts>
 *
 * Run in its own process so a module that fails to load cannot take the
 * whole check run down. `zod` resolves from this tool's node_modules because
 * the module was copied under the tool directory first.
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";

const file = process.argv[2];
if (!file) {
  console.error("usage: export-zod-schemas.ts <module.ts>");
  process.exit(2);
}

const mod: Record<string, unknown> = await import(pathToFileURL(file).href);
const out: Record<string, unknown> = {};
const errors: Record<string, string> = {};

for (const [name, value] of Object.entries(mod).sort(([a], [b]) => a.localeCompare(b))) {
  if (name === "z") continue;
  if (!value || typeof value !== "object" || !("_zod" in value)) continue;
  try {
    // io "input": what a parser accepts off the wire (defaults make fields optional).
    out[name] = z.toJSONSchema(value as z.ZodType, {
      io: "input",
      unrepresentable: "any",
      reused: "inline",
      cycles: "ref",
    });
  } catch (e) {
    errors[name] = e instanceof Error ? e.message : String(e);
  }
}

process.stdout.write(JSON.stringify({ schemas: out, errors }));
