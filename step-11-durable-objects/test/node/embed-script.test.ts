/**
 * npm run embed, end to end, on two throwaway databases built by the real
 * migrations: a shared one and a dedicated one, like HYPERDRIVE and
 * HYPERDRIVE_ENTERPRISE. It runs the real script with the offline stand-in
 * (--embedder test), so it needs no network and no Workers AI token.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../../db/seed.ts";
import { TEST_MODEL } from "../../src/embeddings/vectors.ts";
import {
  applyRealMigrations,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  testDatabaseUrl,
} from "../support/test-database.ts";

const run = promisify(execFile);
const STEP_DIR = join(import.meta.dirname, "..", "..");
const SHARED_COMPANY = "embed-alpha";
const DEDICATED_COMPANY = "embed-beta";
const UNSEEDED_COMPANY = "embed-nobody";

const sharedName = newTestDatabaseName();
const dedicatedName = newTestDatabaseName();
let shared: Client;
let dedicated: Client;

/** Runs scripts/embed.ts with only the database URLs given here, never your env files. */
async function embedScript(args: string[], databases: Record<string, string>): Promise<{ code: number; output: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DATABASE_URL")));
  try {
    const { stdout, stderr } = await run(process.execPath, ["scripts/embed.ts", ...args, "--embedder", "test"], {
      cwd: STEP_DIR,
      // wrangler types declares the Worker's variables on ProcessEnv; a child
      // Node process doesn't need them, so the cast only satisfies that type.
      env: { ...env, ...databases } as NodeJS.ProcessEnv,
    });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, output: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

const bothDatabases = () => ({
  DATABASE_URL: testDatabaseUrl(sharedName),
  DATABASE_URL_HYPERDRIVE_ENTERPRISE: testDatabaseUrl(dedicatedName),
});

/** One company's passages in one database, as the owner with the company set. */
async function passagesOf(db: Client, orgId: string) {
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await db.query<{ document_id: string; version: number; line: number; content: string; dims: number; embedding_model: string }>(
    `SELECT p.document_id, d.version, p.line, p.content, vector_dims(p.embedding) AS dims, p.embedding_model
     FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
     WHERE p.org_id = $1 ORDER BY p.document_id, p.line`,
    [orgId],
  );
  const products = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_model IS NOT NULL",
    [orgId],
  );
  await db.query("COMMIT");
  return { rows, embeddedProducts: products.rows[0]!.n };
}

beforeAll(async () => {
  await Promise.all([createTestDatabase(sharedName), createTestDatabase(dedicatedName)]);
  shared = new Client({ connectionString: testDatabaseUrl(sharedName) });
  dedicated = new Client({ connectionString: testDatabaseUrl(dedicatedName) });
  for (const db of [shared, dedicated]) {
    db.on("error", (error) => console.error("Postgres connection error (embed script test)", error));
    await db.connect();
    await applyRealMigrations(db);
  }
  await seedCompany(shared, SHARED_COMPANY);
  // The dedicated company's data lives in its own database, and the shared
  // database's tenants row says so, as npm run tenant:set-tier would write it.
  await seedCompany(dedicated, DEDICATED_COMPANY);
  await shared.query("BEGIN");
  await shared.query("SELECT set_config('app.tenant_id', $1, true)", [DEDICATED_COMPANY]);
  await shared.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [DEDICATED_COMPANY]);
  await shared.query("COMMIT");
}, 120_000);

afterAll(async () => {
  await shared?.end();
  await dedicated?.end();
  await Promise.all([dropTestDatabase(sharedName), dropTestDatabase(dedicatedName)]);
});

describe("npm run embed", () => {
  it("loads one passage per rule, with its line, a 1,024-number embedding and the model's name", async () => {
    const { code, output } = await embedScript(["--org", SHARED_COMPANY, "--policies", "alpha"], bothDatabases());
    expect(code, output).toBe(0);
    const { rows, embeddedProducts } = await passagesOf(shared, SHARED_COMPANY);
    expect(rows).toHaveLength(15); // three documents, five rules each
    expect(rows.every((r) => r.dims === 1024 && r.embedding_model === TEST_MODEL && r.version === 1)).toBe(true);
    expect(rows.find((r) => r.document_id === "discounts" && r.line === 4)?.content).toContain("up to 15% off");
    expect(embeddedProducts).toBe(13);
  });

  it("run again with the same files, changes nothing: same version, no passage doubled", async () => {
    const { code, output } = await embedScript(["--org", SHARED_COMPANY, "--policies", "alpha"], bothDatabases());
    expect(code, output).toBe(0);
    expect(output).toContain("unchanged, version 1");
    const { rows } = await passagesOf(shared, SHARED_COMPANY);
    expect(rows).toHaveLength(15);
    expect(new Set(rows.map((r) => r.version))).toEqual(new Set([1]));
  });

  it("replaces changed documents: the version goes up and only the new rules remain", async () => {
    // beta has the same document ids with different rules (10% where alpha says 15%).
    const { code, output } = await embedScript(["--org", SHARED_COMPANY, "--policies", "beta"], bothDatabases());
    expect(code, output).toBe(0);
    expect(output).toContain("replaced, version 2");
    const { rows } = await passagesOf(shared, SHARED_COMPANY);
    expect(rows).toHaveLength(15);
    expect(new Set(rows.map((r) => r.version))).toEqual(new Set([2]));
    expect(rows.find((r) => r.document_id === "discounts" && r.line === 4)?.content).toContain("up to 10% off");
    expect(rows.some((r) => r.content.includes("up to 15% off"))).toBe(false);
  });

  it("writes a dedicated company's policies to its own database, and none to the shared one", async () => {
    const { code, output } = await embedScript(["--org", DEDICATED_COMPANY, "--policies", "beta"], bothDatabases());
    expect(code, output).toBe(0);
    expect(output).toContain("HYPERDRIVE_ENTERPRISE");
    const own = await passagesOf(dedicated, DEDICATED_COMPANY);
    expect(own.rows).toHaveLength(15);
    expect(own.rows.find((r) => r.document_id === "discounts" && r.line === 4)?.content).toContain("up to 10% off");
    expect((await passagesOf(shared, DEDICATED_COMPANY)).rows).toHaveLength(0);
  });

  it("stops, writing nothing, if a dedicated company's database isn't in the env file", async () => {
    const { code, output } = await embedScript(["--org", DEDICATED_COMPANY, "--policies", "alpha"], {
      DATABASE_URL: testDatabaseUrl(sharedName),
    });
    expect(code).not.toBe(0);
    expect(output).toContain("DATABASE_URL_HYPERDRIVE_ENTERPRISE is not set");
    // Still beta's rules (10%), not alpha's.
    const { rows } = await passagesOf(dedicated, DEDICATED_COMPANY);
    expect(rows.find((r) => r.document_id === "discounts" && r.line === 4)?.content).toContain("up to 10% off");
  });

  it("refuses a company with no products, an unknown policies folder and a malformed ID", async () => {
    const unseeded = await embedScript(["--org", UNSEEDED_COMPANY, "--policies", "alpha"], bothDatabases());
    expect(unseeded.code).not.toBe(0);
    expect(unseeded.output).toContain("Seed it first");
    expect((await passagesOf(shared, UNSEEDED_COMPANY)).rows).toHaveLength(0);

    const folder = await embedScript(["--org", SHARED_COMPANY, "--policies", "gamma"], bothDatabases());
    expect(folder.code).not.toBe(0);
    expect(folder.output).toContain("No policies folder");

    const badId = await embedScript(["--org", "x'; DROP TABLE products;--", "--policies", "alpha"], bothDatabases());
    expect(badId.code).not.toBe(0);
    expect(badId.output).toContain("Usage:");
  });
});
