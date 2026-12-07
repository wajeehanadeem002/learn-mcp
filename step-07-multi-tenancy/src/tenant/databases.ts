import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * The Hyperdrive bindings a company's data can live behind.
 *
 *   HYPERDRIVE              the shared database: every shared-tier company
 *   HYPERDRIVE_<NAME>       one dedicated database, e.g. HYPERDRIVE_ENTERPRISE
 *
 * Each binding is declared in wrangler.jsonc and points at one database
 * (Hyperdrive connects to one database per config). Adding an enterprise
 * company is configuration, not code: a new binding, its migrations, and a row
 * in the tenants table.
 */
export const SHARED_DATABASE = "HYPERDRIVE";

/** A binding name: the shared one, or HYPERDRIVE_ plus capitals, digits and _. Same rule as the tenants table's CHECK. */
export const DatabaseBinding = z.string().regex(/^HYPERDRIVE(_[A-Z0-9_]{1,50})?$/, "must be HYPERDRIVE or HYPERDRIVE_<NAME>");

/** A route the binding named here can't serve: the company's database is missing from this deployment. */
export class TenantDatabaseUnavailable extends Error {
  constructor(binding: string) {
    super(`No Hyperdrive binding named ${binding} in this Worker. Add it to wrangler.jsonc, or fix the company's tenants row.`);
    this.name = "TenantDatabaseUnavailable";
  }
}

/**
 * The Hyperdrive binding for a database name. Fails closed: a name that isn't
 * a declared Hyperdrive binding throws, and never falls back to the shared
 * database, where a dedicated company's queries don't belong.
 */
export function hyperdriveFor(binding: string): Hyperdrive {
  const name = DatabaseBinding.parse(binding);
  if (name === SHARED_DATABASE) return env.HYPERDRIVE;
  // Looked up by name so a new enterprise binding needs no code change. The
  // name was checked above; the value is checked to be a Hyperdrive binding.
  const candidate: unknown = (env as unknown as Record<string, unknown>)[name];
  const isHyperdrive =
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as { connectionString?: unknown }).connectionString === "string";
  if (!isHyperdrive) throw new TenantDatabaseUnavailable(name);
  return candidate as Hyperdrive;
}
