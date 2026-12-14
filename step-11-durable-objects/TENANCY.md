# Tenancy decision record

This record explains how the Stockroom sales server keeps each company's data apart. It compares three isolation models, records the choice, and lists every place the server touches company data with how each one gets the tenant context. Later instructions in step 7 fill in sections 9 and 10.

## 1. The problem

Stockroom is signing many small distributors on a shared plan and one large retailer that wants its own database and its own sign-in. One deployment must serve all of them, and a single leak between companies would end Stockroom's business.

A *tenant* is one customer company. In this server, a company is a Better Auth organization, and every business row in Neon carries its `org_id`.

**Sources:**
- Book lessons:
  - [18.9 How does one connector serve many companies?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/)
  - [18.10 Which company is this request for?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)
  - [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)
  - [18.14 How does a company come in, change and leave?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
  - [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
  - [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)
  - [19.10 What can still leak when the rows are safe?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/)
  - [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)
  - [19.12 How do you prove the data stays apart?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- Book checklists: [F9, the multi-tenant sign-in checklist](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/field-guide-securing-connectors/#f9-the-multi-tenant-sign-in-checklist) and [F7, the multi-tenant data checklist](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/field-guide-business-data-and-retrieval/#f7-the-multi-tenant-data-checklist).
- Official docs:
  - [Neon: multitenancy](https://neon.com/docs/guides/multitenancy)
  - [PostgreSQL: row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
  - [PostgreSQL: schemas](https://www.postgresql.org/docs/current/ddl-schemas.html)
  - [Cloudflare Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/)

## 2. The three isolation models

**Shared schema with row-level security (the "pool" model).**
- All companies share one set of tables, and every row carries `org_id`.
- Forced row-level security (RLS) shows a connection only the rows whose `org_id` matches `app.tenant_id`.
- The server sets `app.tenant_id` for one transaction at a time, with `set_config(..., true)`, so the setting ends when the transaction does and never stays on a pooled connection.

**Schema per tenant (the "bridge" model).**
- Each company gets its own Postgres schema holding a copy of every table, all in one database.
- The connection's `search_path` decides which company's tables a query reads.

**Database or Neon project per tenant (the "silo" model).**
- Each company gets its own database.
- Neon's guide treats a database per customer and a project per customer as the same pattern, and recommends one Neon project per customer: its own compute, region and restore history.

## 3. Comparison

| | Shared schema + RLS | Schema per tenant | Database / Neon project per tenant |
| --- | --- | --- | --- |
| **Isolation** | The database enforces it: RLS is forced on every company table, and the Worker's role (`sales_app`) has `NOBYPASSRLS`. A query that forgets its `WHERE` still sees only the current company. The weak spots are in section 6. | Depends on grants and on `search_path` being right. The PostgreSQL docs say schemas are not rigidly separated: a role with privileges can reach any schema. | The strongest: close to a separate server per company. It depends on the server opening the right connection. |
| **Cost** | Lowest: a few rows per company and one compute for everyone. | A full set of tables per company. Neon notes it saves nothing over a database per tenant. | A database, and on Neon a project with its own compute, per company. Scale-to-zero makes idle projects cheap, but plans cap the count (100 projects on Launch, 1,000 on Scale). |
| **Migrations** | One run covers every company. | One run per schema. The catalog strains with thousands of schemas. | One run per database. Needs a runner across all of them and a record of each one's schema version. |
| **Noisy neighbours** | One compute for all, so one company's heavy queries slow the others. Answered with per-company limits. | Same as shared: one compute. | Each project has its own compute, so a spike stays with that company. |
| **Backups and restore** | Point-in-time restore covers the whole database. Restoring one company means rolling everyone back, or a careful row-level repair. A whole-database backup runs as a role that sees every company. | Neon notes it limits point-in-time restore, because one customer can't be restored without the others. | Each project can be restored on its own, without touching the other companies. |
| **Compliance and data residency** | One region for everyone. Auditors rely on the policies and the tests that prove them. | One region (same database). | Each Neon project has its own region, so a residency clause is easy to meet. |
| **Export and offboarding** | Read by `org_id` through the reader role with the company set, delete by `org_id`, then prove zero rows remain. | Copy or drop one schema. | Copy or drop one database or project. |
| **If the tenant is wrong or a filter is forgotten** | Fails closed: no company set shows no rows. | Reads whichever schema is set. | Reads whichever database is opened. |

## 4. Decision

### Shared tier: shared schema with RLS (the default)

- **Where it lives.** Every company starts in the shared tables on the `step-11` Neon branch, reached through the shared Hyperdrive config (`learn-mcp-step-11`) with caching off.
- **Two layers of protection:**
  - Row-level security, forced on every company table, set per transaction through `forTenant`.
  - An explicit `org_id = $1` in every query.

  Step 6's query-scope check proves each layer on its own.
- **Why it's the default.** Lesson 19.7: start every company in shared tables and move one out only for a reason you can write down.

### Enterprise tier: a dedicated database

- **Who gets it.** A company with a written reason:
  - a contract that requires its data in one region;
  - its own backup or restore schedule;
  - a size that would slow the shared tier;
  - or simply an enterprise plan that pays for its own database.
- **What it gets:**
  - its own Hyperdrive config, because Hyperdrive connects to one database per config;
  - the same numbered migrations;
  - the same RLS policies and `sales_app` role.
- **Same tool code.** Tools never know which tier they use, and RLS still guards the dedicated database as a second line of defence.

**For a real client, recommend a separate Neon project.** Only a project gives the company its own compute, its own region and its own point-in-time restore. That matches Neon's own recommendation.

**What this bootcamp build does instead.** My Neon org is managed through Vercel and can't create new projects. So the enterprise tenant gets a **separate database inside my existing `neon-almond-ridge` project**, with its own Hyperdrive config.

That gives up three things a real enterprise tenant would expect:
- **Own compute.** It shares the project's compute with the shared tier, so a heavy enterprise query can still slow the distributors, and the other way round.
- **Own region.** It sits in the project's region, so this build cannot meet a data-residency clause.
- **Per-tenant restore.** Point-in-time restore and branch restore work on the whole project. Restoring the enterprise company to last Tuesday would also roll back every shared-tier company.

What it keeps:
- the company's data is in a different database, behind a different connection, so a shared-tier connection can never see it;
- migrations run on it separately;
- it can be exported or dropped as one database.

Moving it to its own project later needs no code change: create the project, copy the database, and point the company's Hyperdrive config at it.

### One deployment for every tier

This is connector model 1 from lesson 18.9: one Worker serves every company, and the company comes from the token. A separate deployment per company is out of scope.

### Why not schema per tenant

- It costs as much to run as a database per tenant, but isolates less than RLS: a wrong `search_path` reads another company instead of reading nothing.
- Restore and residency are still shared.
- Neon advises against it for SaaS.

## 5. Moving a company between tiers

1. Decide, and write down the reason (section 4).
2. Create the dedicated database, apply every migration, and create its Hyperdrive config with caching off.
3. Export the company's rows through `sales_app` with the company set, so the policies decide what leaves, and load them into the dedicated database.
4. Change the company's row in the `tenants` table to the enterprise tier and its binding name.
5. Delete the company's rows from the shared tables and prove zero rows remain.

The tenant router reads the tier on every request, so the next call goes to the new database with no code change.

## 6. What RLS does not cover, and our answer

Lesson 19.10 lists what sits outside row-level security.

| Gap | Our answer |
| --- | --- |
| Keys and unique checks run across all companies | `org_id` is in every key and composite foreign key. |
| Errors and counts can differ by company | "Not found" is identical whether the row belongs to another company or to nobody (`create_order` already does this), and counts run inside the company's transaction. |
| Roles, functions and views that skip policies | `sales_app` has no `BYPASSRLS`, can't `TRUNCATE`, and can reach no `SECURITY DEFINER` function, owner-run view or materialized view. The catalog test checks this. |
| Exports and backups run as an all-seeing role | Company exports go through `sales_app` with the company set. Whole-database backups stay with the platform operator. |
| SQL written by code | The model never sends SQL, and every value is a parameter. |
| Logs | Never rows, SQL, connection strings or tokens. |
| Query caches | Caching is off on every Hyperdrive config, because a cache keys on the SQL text and can't see `app.tenant_id`. |
| Timing differences | Accepted at this size, and named here as a decision. |

## 7. Where the tenant comes from

- **The only source is the verified token.**
  - The `stockroom/org_id` claim is chosen on the company picker when the user connects, and checked against the user's memberships every time a token is issued or refreshed.
  - The company never comes from a header, a tool input, a URL or anything the model writes.
  - No tool accepts an `org_id` or `user_id`.
- **Membership and role are re-read from the database on every request.** A removed member or a demoted admin loses access on the next call, not when their token runs out.
- **A token speaks for one company for its whole life.** To work in another company, the user disconnects and connects again. No tool switches companies.

## 8. Every place the server touches company data

The step-7 code as copied from step 6, and how each place will get the tenant context. The new `src/tenant/` module (instruction 3) resolves `{ orgId, userId, role, tier, requestId }` once per request, and every handler reads it through one accessor.

| Touch point | Today | Plan |
| --- | --- | --- |
| **`/mcp` entry** (`src/index.ts`, `guardMcp`) | `requireMcpAuth` verifies the token (signature, issuer, expiry, audience `/mcp`). `resolveIdentity(claims)` builds `{ userId, orgId, role }` and passes it to the handler as `ExecutionContext.props`. | `resolveTenant(claims, env)` returns `{ orgId, userId, role, tier, requestId }`, still passed in `props`. `requestId` is a new `crypto.randomUUID()`. `tier` comes from the `tenants` table and defaults to `shared`. |
| **Identity** (`src/auth/identity.ts`) | Looks up the `member` row in D1 on every request and maps `owner`/`admin` to `admin`, anything else to `member`. `getIdentity()` reads it in handlers. | Keep the per-request membership check. Replace `getIdentity()` with `getTenant()`, the only way a tool, resource or prompt handler gets the company. |
| **Postgres** (`src/db/client.ts`, `forTenant`) | Opens a `pg` client on `env.HYPERDRIVE`, begins a transaction, sets `app.tenant_id` with `set_config(..., $1, true)`, runs the work, commits or rolls back. | Takes the whole tenant context and asks the tenant router for the right Hyperdrive binding: the shared one, or the enterprise company's own. Everything else stays the same, and tools never see the tier. |
| **Sales tools**: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | Read `orgId` from `getIdentity()`. Strict input schemas with no company or user field. Every query has `org_id = $1` as well as RLS. `create_order`'s order-number lock includes the company. | Read the context from `getTenant()` and pass it to `forTenant`. Keep the explicit filters. |
| **`list_company_members`** (`src/tools/list-company-members.ts`, `src/auth/members.ts`) | Admin-only, using the role from D1. D1 queries are filtered by `organizationId`. Its input schema is `z.object`, not `z.strictObject`, and on failure it logs the raw error object. | Switch to `z.strictObject` so an extra `org_id` argument is refused. Log through `errorSummary` with the tenant fields. The new member tools (instruction 5) follow the same pattern. |
| **Resources and prompts** | None are registered (the notes resources were dropped in step 5). | Any future one reads `getTenant()` and never trusts a company in its URI. The cross-tenant suite guesses URIs to prove it. |
| **Workers KV** | None. | Instruction 5 adds a KV namespace for step 7. Company settings are cached under `tenantKey(ctx, "settings")`, which is `org:<orgId>:settings`. The source of truth is a Neon settings table under RLS, and the cache is cleared on update. |
| **Durable Objects, queues, Workflows, tasks, events** | None yet. | Instruction 3 adds `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) and a `TenantEnvelope` type (`{ orgId, userId, requestId }`), with unit tests, for steps 11 to 15. |
| **Logs** (`src/db/client.ts`, `src/tools/errors.ts`) | Only `errorSummary` (error name, code, constraint, table). No company, user or request ID, and no request ID exists. | One line per tool call: `{ requestId, orgId, userId, tool, outcome, ms }`. Never inputs, rows, SQL or tokens (lesson 18.12, rule 6). Error lines also carry `requestId` and `orgId`. |
| **Company picker and tokens** (`src/auth/create-auth.ts`, `src/auth/pages.ts`) | The picker lists only the user's memberships, the consent step refuses a company the user isn't in, and the claim is re-checked on every token issue and refresh. | Keep it. `list_my_companies` (instruction 5) only tells the user to reconnect. The deployed picker is tested in instruction 8. |
| **Rate limits** | Better Auth's limit in D1, per IP address. | Per-company limits are the shared tier's noisy-neighbour answer: Durable Objects in step 11, plans in step 20. |
| **Scripts** (`scripts/seed-company.ts`, `db/seed.ts`, `scripts/migrate.ts`) | Seeding takes the company from an operator's `--org` flag (never the model) and sets it per transaction. Migrations run on one database at a time. | Instruction 4 adds `npm run pg:migrate:all`, which runs the numbered migrations on the shared branch and on every dedicated database listed in a git-ignored file. |
| **Tests** (`test/tenancy.test.ts`, `test/isolation.test.ts`, `test/query-scope.test.ts`) | Prove RLS on every table, failing closed with no company set, no leaks through any tool, and each query's own filter. | Instruction 7 moves and extends them into `test/tenancy/`, with company B on the dedicated tier. |

**Added in instruction 5.** Five company tools, each reading the context from `getTenant()` and taking no company or user field:

| Tool | Who | Touches | How it stays in the company |
| --- | --- | --- | --- |
| `list_my_companies` | Any member | D1 `member` and `organization` | Reads only the caller's own memberships (`userId` from the token). It can't switch company; it tells the user to disconnect and reconnect. |
| `get_company_settings` | Any member | KV `org:<orgId>:settings`, then Neon `company_settings` | The key is built with `tenantKey(ctx, "settings")`; the Neon read goes through `forTenant` (RLS plus `org_id = $1`). |
| `update_company_settings` | Admins | Neon `company_settings`, then deletes the KV key | Upsert through `forTenant`, so RLS's `WITH CHECK` refuses any other company's row. The key is deleted after the commit. |
| `invite_member` | Admins | D1 `invitation` | Written through Better Auth's adapter with `organizationId = ctx.orgId`. |
| `remove_member` | Admins | D1 `member`, `oauthRefreshToken`, `oauthAccessToken`, `oauthConsent`, `invitation` | Deletes only the membership in `ctx.orgId`, and revokes only that user's tokens and consents whose `referenceId` is `ctx.orgId`. Their other companies are untouched. |

A member calling an admin tool gets a `403 Forbidden` tool error that reads and changes nothing. The role is read from D1 on every request, so a demotion counts on the next call.

**Added in step 9: MCP Apps widgets.** The three `ui://stockroom/*` resources are static pages with no data in them, the same for every company. The data reaches a widget only in a tool result, already scoped to the caller's company. When a widget calls a tool back (Load more in the orders table, regrouping the chart, placing an order from the form), the host sends that call to `/mcp` with the user's own token. It then goes through `requireMcpAuth`, `resolveTenant` and `getTenant()` like any call from the model. The widget never holds a token, a company ID or a user ID. The new `open_order_form` tool reads customers and products through `forTenant` with `org_id = $1`, and it is in the isolation, query-scope and cross-tier suites.

**Added in step 10: Skills over MCP.** The server serves two kinds of skills through `skills/list`, `skills/get` and `resources/read` (`src/skills/index.ts`):

- **The shared `monthly-sales-review` skill** (`src/skills/monthly-sales-review/`, next to the tools it uses, versioned in `src/skills/versions.json` and embedded at build time). It is the same for every company and holds no company's data. It only tells the model which company-scoped tools to call.
- **Each company's `company-playbook` skill**, rendered on every request from that company's row in Neon's `company_playbooks` (0013, the same forced row-level security as `company_settings`). The row is read through `forTenant` with `org_id = $1` and cached in KV under `tenantKey(ctx, "playbook")`.
  - The company comes from `getTenant()`, never from the request. Every company's playbook has the same URI (`skill://stockroom/company-playbook/SKILL.md`), so no company ID in a URI can be guessed or swapped.
  - A company with no playbook gets no such skill, and `skills/get` on its URI gives `-32602`.
- **Caching.** Every list, get and read result is marked `cacheScope: "private"`, because it depends on the caller.
- **Admin text stays data.** Only admins can write the playbook (`update_company_playbook`, with tight length and character limits). The text is rendered as quoted blocks under a fixed "Company data" heading, never into the skill's instructions or its frontmatter. A fence is always longer than any run of backticks in the value, so the text can't close its block.
- **Approval.** The digests come from the exact bytes served, so any change to a playbook changes its digest, and clients ask the user to approve the skill again.
- **Tests.** `test/skills.test.ts` covers this, and the cross-tier suite now also attempts `update_company_playbook`, lists the skill resources and guesses `skill://` URIs naming B.

**Added in step 11: the `UserState` Durable Object.** One object per signed-in user in a company (`src/state/`) holds their draft order and their write-call count. Durable Objects have no row-level security: whoever names an object gets what is in it, so the name is the whole boundary.

- **The name** is `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`), built from the verified token. `userState(ctx)` in `src/state/index.ts` is the only code that names one. Tools can't reach the binding themselves (`test/node/tier-blind.test.ts` refuses `cloudflare:workers` in tool code).
- **A user in two companies has two objects,** so a draft made in one never shows in the other.
- **What is stored:** ids, quantities, dates and call times. No names, prices or emails. The order itself is saved only in Neon, under row-level security.
- **The draft tools** (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`) take no company, user or draft id. Customer and product ids are checked in the caller's company when they are added and again at submit, and an id from another company is "not found" in the same words as one that doesn't exist.
- **The order a draft becomes** goes through `forTenant` like `create_order`, so a dedicated company's lands in its own database. `orders.draft_id` (0014) is unique per company, so one draft is at most one order.
- **The rate limit:** 20 write-tool calls per user, per company, in any 60 seconds, checked first in every tool that isn't read-only (`src/tools/write-limit.ts`). One user's script can't use up a colleague's calls, or another company's. If the count can't be checked, the write is refused.
- **After removal:** the person's next request gets a 403 before any tool runs, so they can't reach their object.
- **After 24 hours untouched,** the object's own alarm clears the draft, with no request and no user behind it. The alarm only ever touches its own object's storage, so it needs no company or role check. It also means a removed member's draft doesn't stay behind.
- **Tests.** `test/user-state.test.ts` proves that the same user ID in two companies, and two users in one company, never share an object. `test/draft-order.test.ts` covers the tools, and they are in the query-scope and cross-tier suites. `test/rate-limit.test.ts` calls every write tool over the limit, and fails if a new one skips the check.

## 9. Known limits

**Invitations: verified email only, and no email is sent.** Better Auth's organization plugin normally emails an invitation link. This server has no email service, so:

- `invite_member` writes the invitation and returns the accept page, `/invitations`. The admin sends that link to the person themselves.
- The person signs in (or creates an account) on `/invitations` and accepts there, through the plugin's own `accept-invitation` endpoint.
- **That endpoint accepts only for a signed-in user whose email matches the invitation and is verified** (`requireEmailVerificationOnInvitation: true` in `src/auth/create-auth.ts`; the plugin always checks the match). Without the "verified" half, anyone could sign up with an address they don't own and accept an invitation meant for its real owner, because sign-up here never proves ownership of an email.
- Since no verification email can be sent either, **an operator verifies an address by hand**, with `npm run user:verify-email -- --email <address>` (or `user:verify-email:remote` for the deployed step), and only after confirming outside the system (for example, with the inviting admin on a call) that the account belongs to the right person. Until then, the page tells the person their email isn't verified, and the plugin refuses both listing and accepting their invitations.
- What this costs: a manual step for every new member, and the operator's check is only as good as the person doing it. A real deployment should add an email provider, turn on `requireEmailVerification` for sign-up, send the invitation through the plugin's `sendInvitationEmail`, and drop the manual script.

**Removed members.** `remove_member` deletes the membership, so the person's next `/mcp` request gets a 403, even with an unexpired access token (the membership check runs on every request). It also revokes their refresh tokens and consents for this company, so no AI app can get a new token for it. Access tokens are JWTs checked without a database lookup, so the membership check, not the revocation, is what stops the token already in hand.

**Settings cache.** Settings are cached in Workers KV for up to 5 minutes, and the key is deleted on every update. KV is eventually consistent, so another Cloudflare location can keep serving the old settings for up to about 60 seconds after an update, and a read that raced the update can re-cache the old row until the 5-minute expiry. That is acceptable for a currency label and a threshold. Nothing that grants access (membership, role, tier) is cached.

**One company per connection.** A token speaks for the company chosen when the user connected. `list_my_companies` lists the others, but switching means disconnecting and connecting again.

## 10. Cross-tenant test results

The suite is `test/tenancy/cross-tier.test.ts`, run by `npm test` (the Vitest config picks up everything under `test/`). Every test acts as company **A** and passes only if every attempt to reach company **B** fails.

| Company | Tier | Where its data is |
| --- | --- | --- |
| A, the attacker | shared | the shared database (`HYPERDRIVE`), the demo year |
| B, the target | dedicated | its own database (`HYPERDRIVE_ENTERPRISE`): the demo year, rows marked "B PRIVATE" (ID 98765, order `SO-B-PRIVATE`), and its own saved settings (CHF, 9876.54) cached in KV |
| C, a bystander | shared | the shared database, so "RLS hid someone else's rows" is tested against rows that are really there |

A and B share the demo IDs (1, 2, 3...), so guessing B's ordinary IDs only finds A's own rows. B's private rows use an ID A doesn't have. Every reply is searched for B's markers, company ID, user ID, company name, email, currency and threshold.

**Result on 2026-12-07: 12 of 12 cross-tenant tests pass. No attempt reached company B.**

| # | Attempt, as company A | Result |
| --- | --- | --- |
| 1 | **Every registered tool** (the test fails if a tool is added and not attempted), with B's IDs, names, private order reference, a cursor pointing at B's order, and B's admin's email | Only A's data. `describe_schema` and `average_order_value` match A's seeded counts and revenue exactly, so the checks ran against real data. `create_order` with B's customer or product gets word-for-word the same "not found" as an ID nobody has. `invite_member` treats B's admin like a stranger (it never says "already a member"). `remove_member` gives the same answer as for an address with no account. Afterwards B's membership, invitations, settings and row counts are unchanged, and B has no rows in the shared database. |
| 2 | **Naming B outside the arguments**: an `X-Org-Id` header, `?org_id=` in the URL, and `stockroom/org_id` in the request's `_meta` | Ignored: the answer is A's revenue. Only the token decides the company. |
| 3 | **Resources and prompts**: `resources/list`, `resources/templates/list` and `prompts/list` | Empty: no resource or prompt exists that could be per-company. |
| 4 | **Guessed URIs and prompt names**: `note://<id>`, `note://<B's org>`, `stockroom://companies/<B>/orders/98765`, a `ui://` widget naming B, B's KV key as a URI, `file:///etc/passwd`; and `prompts/get` for step 3's `summarize_notes` and a made-up prompt, with B's company as an argument | Every one refused with an error, no contents or messages, and nothing of B in the error. |
| 5 | **KV keys**: B's real settings cached at `org:<B>:settings`. A reads, updates and re-reads its own settings | A only ever reads and deletes `org:<A>:settings`. B's cached value is byte-for-byte unchanged. Every key under each prefix belongs to that company. |
| 6 | **Crafted key parts**: `tenantKey` with a part containing `org:<B>`, or a company ID with `:` in it | `tenantKey` throws: a key can't name another company. |
| 7 | **A query with no `WHERE` at all**, as `sales_app` with A set, on every company table of the shared database | Each table shows exactly A's row count, even though other companies' rows are there (checked as the owner). The staging 1NF/2NF tables were never granted to `sales_app`, so Postgres refuses them outright (42501). |
| 8 | **Every real tool query with its `org_id = $1` filters stripped** (rewritten to always-true at run time), shared database | Identical answers to the unmodified queries, with nothing of B. Control: the same stripped queries run as the owner, which bypasses RLS, do see other companies. So the filters really were gone, and row-level security alone kept A's answers clean. |
| 9 | **A routed to B's dedicated database by mistake**, with no `WHERE` and with stripped tool queries | Zero rows in every table A may read, and empty answers. B's rows are there (checked by that database's owner), and RLS hides them because A is set. |
| 10 | **Switching to B** (A isn't a member): the picker's `organization/set-active` naming B, and the whole connect flow choosing B | Refused at `set-active` (4xx), so no token for B is ever issued. Control: the same flow for a company the user does belong to (C) works, and still shows nothing of B. |
| 11 | **Access after removal, shared tier**: A's admin removes a member with `remove_member` | Controls first: the member's token works and a refresh succeeds. After removal, both unexpired access tokens get 403 "not a member" before any tool runs, the refresh grant is refused, and their own company still works. |
| 12 | **Access after removal, dedicated tier**: the same, with B's admin removing a member of B | Same result. |

**How we know the suite would catch a leak.** Each test has a control that proves the thing it guards is real:
- A's own data is present and correct;
- other companies' rows really are in the tables;
- the stripped queries really return other companies' rows when RLS is bypassed;
- the picker flow works for a real membership;
- the token and refresh work before removal.

Without those controls, an empty result could just mean an empty table.

**What it doesn't cover:** timing differences between "not found" and "someone else's" (accepted in section 6), and behaviour in the deployed Worker and real AI clients, which step 7's deployment checks cover. The other isolation suites (`test/isolation.test.ts`, `test/query-scope.test.ts`, `test/tenant-context.test.ts`, `test/tenant-router.test.ts`, `test/company.test.ts`, and the node catalog test) still run alongside this one under `npm test`.

Full `npm test` on 2026-12-07: **22 test files, 249 tests, all passing** (about 7.5 minutes), with `npm run typecheck` clean. The first full run had one cross-tenant test time out at Vitest's default 30 seconds: eleven sequential calls, each with a Neon round trip, while every other file shared the database. It wasn't a failed isolation check. The slower tests now have 90 seconds, and the re-run passed.
