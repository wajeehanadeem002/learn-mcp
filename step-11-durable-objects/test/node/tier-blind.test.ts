/**
 * No tool code knows which tier it is using (step 7, instruction 4).
 *
 * The tools (src/tools) and their queries (src/sales) only pass the tenant
 * context to forTenant. They must never read the tier or the database, name a
 * Hyperdrive binding, or call the router: that would let a tool behave
 * differently for an enterprise company, or open a connection the router
 * didn't choose. This reads the source files and fails on any of those.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "src");
const TIER_BLIND = ["tools", "sales"];

const FORBIDDEN: [RegExp, string][] = [
  [/\.tier\b|\btier\s*[:=]|\{[^}]*\btier\b[^}]*\}\s*=/, "reads the tier"],
  [/\.database\b|\{[^}]*\bdatabase\b[^}]*\}\s*=/, "reads the database binding"],
  [/HYPERDRIVE/, "names a Hyperdrive binding"],
  [/\b(hyperdriveFor|routeFor|SHARED_DATABASE)\b/, "uses the router directly"],
  [/cloudflare:workers/, "reads env (and its bindings) directly"],
  [/new Client\(/, "opens its own database connection"],
];

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  // By name, not isFile(): that is false for a file OneDrive has tagged, which would skip it.
  return entries.filter((e) => e.name.endsWith(".ts")).map((e) => join(e.parentPath, e.name));
}

describe("tool code is tier-blind", () => {
  it("never reads the tier or database, names a binding, or opens a connection", async () => {
    const problems: string[] = [];
    for (const folder of TIER_BLIND) {
      for (const file of await sourceFiles(join(ROOT, folder))) {
        const text = await readFile(file, "utf8");
        for (const [pattern, what] of FORBIDDEN) {
          if (pattern.test(text)) problems.push(`${file.slice(ROOT.length + 1)} ${what}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("checks the folders it means to (they exist and hold the tools)", async () => {
    const tools = await sourceFiles(join(ROOT, "tools"));
    expect(tools.length).toBeGreaterThanOrEqual(7);
  });
});
