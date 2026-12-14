import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import { type TenantContext, tenantKey } from "../tenant";
import { CACHE_TTL_SECONDS } from "./settings";

/**
 * Each company's playbook: its monthly sales target, product terms and
 * sign-off steps. Stored in Neon (public.company_playbooks, under row-level
 * security), cached in Workers KV under org:<orgId>:playbook, and served to the
 * company's own users as the company-playbook skill (src/skills/).
 *
 * The same pattern as the company settings (./settings.ts): Neon is the source
 * of truth, reads try KV first, and an update writes Neon and then deletes the
 * key. A stale copy lives at most CACHE_TTL_SECONDS.
 *
 * The text in here is written by a company admin. It is DATA: the skill
 * renders it quoted, under a fixed heading, and never as instructions.
 */

/** The limits, shared by the tool's input schema and the stored shape. The database checks the same ones (0013). */
export const PLAYBOOK_LIMITS = {
  productTermsChars: 1000,
  signOffSteps: 8,
  signOffStepChars: 200,
  maxTarget: 9_999_999_999.99,
} as const;

export const CompanyPlaybook = z.object({
  monthly_sales_target: z
    .string()
    .regex(/^\d{1,10}\.\d{2}$/)
    .nullable()
    .describe("The revenue the company aims for each month, in its currency, as decimal text; null if not set."),
  product_terms: z.string().max(PLAYBOOK_LIMITS.productTermsChars).describe("The company's product and pricing terms."),
  sign_off_steps: z
    .array(z.string().max(PLAYBOOK_LIMITS.signOffStepChars))
    .max(PLAYBOOK_LIMITS.signOffSteps)
    .describe("Who signs off a monthly sales review, in order."),
  updated_at: z.iso.datetime().describe("When an admin last changed it (ISO 8601, UTC)."),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

/** What an admin may change. Every field is optional; the tool checks that at least one is given. */
export type PlaybookChange = {
  monthly_sales_target?: number;
  product_terms?: string;
  sign_off_steps?: string[];
};

type Row = { monthly_sales_target: string | null; product_terms: string; sign_off_steps: string[]; updated_at: Date };

function fromRow(row: Row): CompanyPlaybook {
  return {
    monthly_sales_target: row.monthly_sales_target,
    product_terms: row.product_terms,
    sign_off_steps: row.sign_off_steps,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** The KV key for a company's playbook: org:<orgId>:playbook. */
export function playbookKey(ctx: Pick<TenantContext, "orgId">): string {
  return tenantKey(ctx, "playbook");
}

/**
 * What is cached: the playbook, or that the company has none (so a company
 * without one doesn't send every skills/list to Neon).
 */
const Cached = z.object({ playbook: CompanyPlaybook.nullable() });

/** Reads the company's playbook, or null if no admin has written one. From the cache when it has it. */
export async function getCompanyPlaybook(ctx: TenantContext): Promise<CompanyPlaybook | null> {
  const key = playbookKey(ctx);

  // A cache problem must never break a read: on any error, or a value that
  // doesn't parse, go to Neon instead.
  try {
    const cached = Cached.safeParse(await env.TENANT_CACHE.get(key, "json"));
    if (cached.success) return cached.data.playbook;
  } catch (error) {
    console.error("playbook cache read failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }

  const playbook = await forTenant(
    ctx,
    async (client) => {
      // org_id = $1 as well as row-level security: two layers, as in every query.
      const { rows } = await client.query<Row>(
        `SELECT monthly_sales_target::text AS monthly_sales_target, product_terms, sign_off_steps, updated_at
         FROM public.company_playbooks WHERE org_id = $1`,
        [ctx.orgId],
      );
      return rows[0] ? fromRow(rows[0]) : null;
    },
    { readOnly: true },
  );

  try {
    await env.TENANT_CACHE.put(key, JSON.stringify({ playbook }), { expirationTtl: CACHE_TTL_SECONDS });
  } catch (error) {
    console.error("playbook cache write failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }
  return playbook;
}

/**
 * Saves a change to the company's playbook in Neon, then clears the cached
 * copy. Fields left out keep their current value. The caller must already
 * have checked that the user is an admin.
 */
export async function updateCompanyPlaybook(
  ctx: TenantContext,
  change: PlaybookChange,
): Promise<{ playbook: CompanyPlaybook; cacheCleared: boolean }> {
  const playbook = await forTenant(
    ctx,
    async (client) => {
      const { rows } = await client.query<Row>(
        `INSERT INTO public.company_playbooks AS p (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_by)
         VALUES ($1, $2::numeric, coalesce($3::text, ''), coalesce($4::text[], '{}'), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           monthly_sales_target = coalesce($2::numeric, p.monthly_sales_target),
           product_terms        = coalesce($3::text, p.product_terms),
           sign_off_steps       = coalesce($4::text[], p.sign_off_steps),
           updated_at           = now(),
           updated_by           = $5
         RETURNING monthly_sales_target::text AS monthly_sales_target, product_terms, sign_off_steps, updated_at`,
        [
          ctx.orgId,
          change.monthly_sales_target ?? null,
          change.product_terms ?? null,
          change.sign_off_steps ?? null,
          ctx.userId,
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
    await env.TENANT_CACHE.delete(playbookKey(ctx));
  } catch (error) {
    cacheCleared = false;
    console.error("playbook cache delete failed", { requestId: ctx.requestId, orgId: ctx.orgId, error: String(error) });
  }
  return { playbook, cacheCleared };
}
