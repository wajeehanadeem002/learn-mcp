import { describe, expect, it } from "vitest";
import { withReadOnly } from "../src/db/client";

describe("the Worker's connection to Postgres", () => {
  it("reaches this test run's own database, with the migrations applied", async () => {
    const row = await withReadOnly(async (client) => {
      const { rows } = await client.query<{ database: string; history: string | null }>(
        "SELECT current_database() AS database, to_regclass('public.schema_migrations')::text AS history",
      );
      return rows[0];
    });
    expect(row.database).toMatch(/^test_run_\d+_[0-9a-f]{6}$/);
    expect(row.history).toBe("schema_migrations");
  });

  it("refuses writes, because every query runs in a read-only transaction", async () => {
    await expect(withReadOnly((client) => client.query("CREATE TABLE should_not_exist (id int)"))).rejects.toMatchObject({
      // 25006: read_only_sql_transaction
      code: "25006",
    });
  });

  it("listens for connection errors on every client, so a dropped connection can't crash the request", async () => {
    const listeners = await withReadOnly(async (client) => client.listenerCount("error"));
    expect(listeners).toBeGreaterThanOrEqual(1);
  });

  it("passes values as parameters, so quotes in them are data, not SQL", async () => {
    const value = "O'Brien'); DROP TABLE schema_migrations; --";
    const echoed = await withReadOnly(async (client) => {
      const { rows } = await client.query<{ value: string }>("SELECT $1::text AS value", [value]);
      return rows[0].value;
    });
    expect(echoed).toBe(value);
  });
});
