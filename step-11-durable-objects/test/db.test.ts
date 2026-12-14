import { describe, expect, it, vi } from "vitest";
import { errorSummary, forTenant } from "../src/db/client";
import { databaseFailure } from "../src/tools/errors";

const DEMO = { orgId: "demo-stockroom", database: "HYPERDRIVE" };

describe("the Worker's connection to Postgres", () => {
  it("reaches this test run's own database through the HYPERDRIVE binding, with the migrations applied", async () => {
    const row = await forTenant(
      DEMO,
      async (client) => {
        const { rows } = await client.query<{ database: string }>("SELECT current_database() AS database");
        return rows[0];
      },
      { readOnly: true },
    );
    expect(row.database).toMatch(/^test_run_\d+_[0-9a-f]{6}$/);
  });

  it("logs in as sales_app, the connector role, which can't skip row-level security or change roles", async () => {
    const role = await forTenant(
      DEMO,
      async (client) => {
        const { rows } = await client.query(
          `SELECT current_user AS name, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
           FROM pg_roles WHERE rolname = current_user`,
        );
        return rows[0];
      },
      { readOnly: true },
    );
    expect(role).toEqual({
      name: "sales_app",
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
    });
  });

  it("can't change the schema, even in a write transaction", async () => {
    await expect(
      forTenant(DEMO, (client) => client.query("CREATE TABLE should_not_exist (id int)"), { readOnly: false }),
    ).rejects.toMatchObject({ code: "42501" }); // insufficient_privilege
  });

  it("can't read the migration history, which isn't business data", async () => {
    await expect(
      forTenant(DEMO, (client) => client.query("SELECT * FROM public.schema_migrations"), { readOnly: true }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses writes in a read-only transaction", async () => {
    await expect(
      forTenant(
        DEMO,
        (client) => client.query("INSERT INTO categories (org_id, name) VALUES ('demo-stockroom', 'x')"),
        { readOnly: true },
      ),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("sets the company for the transaction only, so the next transaction on the connection starts with none", async () => {
    const seen = await forTenant(
      DEMO,
      async (client) => {
        const inside = (await client.query<{ v: string }>("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
        await client.query("COMMIT");
        const after = (await client.query<{ v: string | null }>("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
        await client.query("BEGIN"); // so forTenant's own COMMIT has a transaction to end
        return { inside, after };
      },
      { readOnly: true },
    );
    expect(seen.inside).toBe("demo-stockroom");
    // Once set in a session, Postgres reports an ended local setting as '' rather than null.
    expect(seen.after ?? "").toBe("");
  });

  it("listens for connection errors on every client, so a dropped connection can't crash the request", async () => {
    const listeners = await forTenant(DEMO, async (client) => client.listenerCount("error"), { readOnly: true });
    expect(listeners).toBeGreaterThanOrEqual(1);
  });

  it("keeps row values out of logs and replies when a query fails", async () => {
    // A real error from Postgres, shaped like a duplicate-key error: its
    // detail holds a row's values, as Postgres's own does.
    const error = await forTenant(
      DEMO,
      (client) =>
        client.query(`DO $$ BEGIN RAISE unique_violation USING MESSAGE = 'duplicate key value',
                        DETAIL = 'Key (org_id, email)=(demo-stockroom, secret@customer.example) already exists.',
                        CONSTRAINT = 'customers_org_id_email_key'; END $$`),
      { readOnly: true },
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "23505" });
    expect(JSON.stringify(errorSummary(error))).not.toContain("secret@customer.example");
    expect(errorSummary(error)).toMatchObject({ code: "23505", constraint: "customers_org_id_email_key" });

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const reply = databaseFailure("create the order", error);
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(logged).not.toContain("secret@customer.example");
    expect(logged).toContain("customers_org_id_email_key");
    expect(JSON.stringify(reply)).not.toContain("secret@customer.example");
  });

  it("passes values as parameters, so quotes in them are data, not SQL", async () => {
    const value = "O'Brien'); DROP TABLE schema_migrations; --";
    const echoed = await forTenant(
      DEMO,
      async (client) => {
        const { rows } = await client.query<{ value: string }>("SELECT $1::text AS value", [value]);
        return rows[0].value;
      },
      { readOnly: true },
    );
    expect(echoed).toBe(value);
  });
});
