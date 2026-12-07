import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import { type TenantContext, tenantKey } from "../tenant";

/**
 * Per-company settings: stored in Neon (public.company_settings, under
 * row-level security) and cached in Workers KV under org:<orgId>:settings.
 *
 * Neon is the source of truth. KV is only a cache for config that may be a
 * little stale: reads try KV first, fall back to Neon and fill the cache;
 * updates write Neon, then delete the key, so the next read loads the new row.
 *
 * Two kinds of staleness remain, and both are bounded by CACHE_TTL_SECONDS:
 *   - KV is eventually consistent: another Cloudflare location may still
 *     serve its copy of the old value for up to about 60 seconds after the delete.
 *   - A read that loaded the old row just before an update can put it back
 *     just after the delete. The TTL makes that copy expire on its own.
 * That is fine for display settings, never for anything that grants access:
 * roles and membership are never cached (they are read on every request).
 *
 * Tools call these functions with their tenant context and never touch KV or
 * the database themselves.
 */

/** How long a cached copy may live. KV's minimum is 60 seconds. */
export const CACHE_TTL_SECONDS = 300;

export const DEFAULT_SETTINGS = {
  currency: "USD",
  fiscal_year_start_month: 1,
  sales_threshold: "0.00",
} as const;

export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code the company reports in, e.g. USD."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the fiscal year starts: 1 = January ... 12 = December."),
  sales_threshold: z
    .string()
    .regex(/^\d{1,10}\.\d{2}$/)
    .describe("The order total, in the company's currency, that counts as a large sale. Decimal text, e.g. \"1000.00\"."),
  is_default: z.boolean().describe("true if the company has never saved settings and these are the defaults."),
  updated_at: z.iso.datetime().nullable().describe("When an admin last changed them (ISO 8601, UTC), or null for the defaults."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** What an admin may change. Every field is optional; at least one is checked by the tool. */
export type SettingsChange = {
  currency?: string;
  fiscal_year_start_month?: number;
  sales_threshold?: number;
};

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: Date };

function fromRow(row: Row): CompanySettings {
  return {
    currency: row.currency,
    fiscal_year_start_month: row.fiscal_year_start_month,
    sales_threshold: row.sales_threshold,
    is_default: false,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** The KV key for a company's settings: org:<orgId>:settings. */
export function settingsKey(ctx: Pick<TenantContext, "orgId">): string {
  return tenantKey(ctx, "settings");
}

/** Reads the company's settings: from the cache if it has them, otherwise from Neon (then caches them). */
export async function getCompanySettings(ctx: TenantContext): Promise<{ settings: CompanySettings; fromCache: boolean }> {
  const key = settingsKey(ctx);

  // A cache problem must never break a read: on any error, or a value that
  // doesn't parse (an old shape, a bad write), go to Neon instead.
  try {
    const cached = CompanySettings.safeParse(await env.TENANT_CACHE.get(key, "json"));
    if (cached.success) return { settings: cached.data, fromCache: true };
  } catch (error) {
    console.error("settings cache read failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }

  const settings = await forTenant(
    ctx,
    async (client) => {
      // org_id = $1 as well as row-level security: two layers, as in every query.
      const { rows } = await client.query<Row>(
        `SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at
         FROM public.company_settings WHERE org_id = $1`,
        [ctx.orgId],
      );
      return rows[0] ? fromRow(rows[0]) : { ...DEFAULT_SETTINGS, is_default: true, updated_at: null };
    },
    { readOnly: true },
  );

  try {
    await env.TENANT_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  } catch (error) {
    console.error("settings cache write failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }
  return { settings, fromCache: false };
}

/**
 * Saves a change to the company's settings in Neon, then clears the cached
 * copy. Fields left out keep their current value (or the default, for a
 * company that has never saved any). The caller must already have checked
 * that the user is an admin.
 */
export async function updateCompanySettings(
  ctx: TenantContext,
  change: SettingsChange,
): Promise<{ settings: CompanySettings; cacheCleared: boolean }> {
  const settings = await forTenant(
    ctx,
    async (client) => {
      const { rows } = await client.query<Row>(
        `INSERT INTO public.company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, coalesce($2::text, $6::text), coalesce($3::integer, $7::integer), coalesce($4::numeric, $8::numeric), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           currency                = coalesce($2::text, s.currency),
           fiscal_year_start_month = coalesce($3::integer, s.fiscal_year_start_month),
           sales_threshold         = coalesce($4::numeric, s.sales_threshold),
           updated_at              = now(),
           updated_by              = $5
         RETURNING currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at`,
        [
          ctx.orgId,
          change.currency ?? null,
          change.fiscal_year_start_month ?? null,
          change.sales_threshold ?? null,
          ctx.userId,
          DEFAULT_SETTINGS.currency,
          DEFAULT_SETTINGS.fiscal_year_start_month,
          DEFAULT_SETTINGS.sales_threshold,
        ],
      );
      return fromRow(rows[0]!);
    },
    { readOnly: false },
  );

  // After the commit, never before: deleting first would let a read in
  // between cache the old row again.
  let cacheCleared = true;
  try {
    await env.TENANT_CACHE.delete(settingsKey(ctx));
  } catch (error) {
    cacheCleared = false;
    console.error("settings cache delete failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }
  return { settings, cacheCleared };
}
