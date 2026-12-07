**Live MCP URL:** https://learn-mcp-step-07.wajeeha-mcp.workers.dev/mcp

# Step 07 notes: multi-tenant server

One deployment now serves many companies. The decision record, the touch-point plan and the cross-tenant test results are in `TENANCY.md`.

## What I built

- **Isolation model:** shared schema with forced row-level security for most companies, and a dedicated database (`stockroom_enterprise`) for an enterprise company, each with its own Hyperdrive config (caching off). My Neon org can't create new projects, so the dedicated database is inside the same project; `TENANCY.md` records what that gives up.
- **Tenant context:** `{ orgId, userId, role, tier }` is resolved once per request from the verified token. Membership and role are re-checked in D1 on every request, so a removed member or a demoted admin loses access on the next call. No tool takes an `org_id` or `user_id`.
- **Tenant router:** a `tenants` table decides which database each company uses. The tools never know the tier.
- **Helpers:** `tenantKey()` for KV keys, `tenantObjectName()` for Durable Objects, and a `TenantEnvelope` type for later steps.
- **Company tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only, cached in KV under `org:<orgId>:settings`), `invite_member` and `remove_member` (admin only), plus an `/invitations` page that accepts only a verified email.
- **Tests:** `test/tenancy/` tries to reach another company in every way (guessed IDs, URIs, KV keys, a query with its `WHERE` removed, switching, removal). Every attempt fails. 249 tests pass.

## Testing in the clients

- **Claude (Claude Desktop, Chat view)**, with two test users:
  - **Company A (shared tier):** listed my companies and settings, paged through orders with the cursor, and changed the currency to EUR as admin.
  - **Company B (dedicated tier):** created order `SO-2026-0001`. `npm run tenant:where:step` showed it only in `stockroom_enterprise` (125 orders) while company A stayed at 124 in `neondb`.
  - Asking to switch to another company was refused: no tool changes the company, you reconnect instead.
  - **One user in two companies:** company B's admin invited user A; I verified the email with `user:verify-email:remote` and accepted on `/invitations`. After reconnecting, the company picker let me choose company B (no loop). As a member there, `update_company_settings` returned "403 Forbidden: only company admins can change the company settings". See `claude.png`.
- **ChatGPT:** not tested. I don't have my own ChatGPT account yet.
- **Single sign-on (instruction 6):** optional, skipped.

## Project defence

Video: optional for this step per instructor, not recorded.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** One server can serve many companies safely when the company comes only from the token, every key and query carries the company, and the database itself enforces row-level security. A router can send a big customer to its own database without the tools knowing.
- **What was hard and how I got past it:** Testing two users on one computer was confusing, because the browser kept the first user signed in. I deleted the site's cookie in Chrome before signing in as the other user.
- **What I will learn next on my own:** I want to understand company single sign-on (the optional instruction) and test with ChatGPT when I have my own account.