/**
 * Marks one user's email address as verified, so they can accept a company
 * invitation on /invitations. The operator's stand-in for a verification
 * email, which this server can't send (TENANCY.md, section 9).
 *
 * Run it only AFTER checking, outside this system, that the person who
 * signed up really owns that address (for example, the admin who invited them
 * confirms it on a call). Verifying the wrong person lets them accept an
 * invitation meant for someone else.
 *
 *   npm run user:verify-email -- --email sara@example.com            (local D1, for wrangler dev)
 *   npm run user:verify-email:remote -- --email sara@example.com     (the deployed step's D1)
 *
 * It shows the account it found and changes exactly that one row.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";

const DATABASE = "learn-mcp-step-07-auth";

const { values } = parseArgs({
  options: { email: { type: "string" }, remote: { type: "boolean", default: false } },
});
const email = (values.email ?? "").trim().toLowerCase();

// The address goes into SQL text (wrangler d1 execute takes no parameters), so
// accept only the characters an ordinary address has: never a quote.
if (!/^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,189}\.[a-z]{2,24}$/.test(email)) {
  console.error("Pass --email <address>, a plain email address such as sara@example.com.");
  process.exit(1);
}

const where = values.remote ? "--remote" : "--local";
const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");

function d1(sql: string): { results: Record<string, unknown>[]; meta?: { changes?: number } }[] {
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, where, "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(out) as { results: Record<string, unknown>[]; meta?: { changes?: number } }[];
}

const found = d1(`SELECT "name", "email", "emailVerified" FROM "user" WHERE "email" = '${email}'`)[0]?.results ?? [];
if (found.length === 0) {
  console.error(`No account with ${email} in ${DATABASE} (${where}). They must create one first, on /invitations.`);
  process.exit(1);
}
const user = found[0]!;
if (Number(user.emailVerified) === 1) {
  console.log(`${user.name} <${user.email}> is already verified. Nothing changed.`);
  process.exit(0);
}

const changed = d1(`UPDATE "user" SET "emailVerified" = 1, "updatedAt" = '${new Date().toISOString()}' WHERE "email" = '${email}'`)[0]
  ?.meta?.changes;
console.log(`Verified ${user.name} <${user.email}> in ${DATABASE} (${where}); ${changed ?? "?"} row changed.`);
console.log("They can now accept their invitations on /invitations.");
