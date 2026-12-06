/**
 * Config for Better Auth's CLI only (npm run auth:generate), never deployed.
 *
 * The CLI runs in Node and can't reach D1, so it builds the SAME config as the
 * Worker (src/auth/create-auth.ts) against an empty in-memory SQLite database.
 * D1 is SQLite too, so the SQL it writes to migrations/ is what D1 needs. The
 * secret and URL are placeholders: generating a schema never uses them.
 */
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/create-auth";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  secret: "schema-generation-only-placeholder-not-a-real-secret",
  baseURL: "http://localhost:8787",
});
