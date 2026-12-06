**Live MCP URL:** https://learn-mcp-step-04.wajeeha-mcp.workers.dev/mcp

# Step 04 notes: auth with Better Auth and D1

The step 3 notes server now needs a sign-in. Claude and ChatGPT run an OAuth sign-in when the connector is added, then send a bearer token with every `/mcp` call. Better Auth, inside the same Worker, is the OAuth server; Cloudflare D1 holds its users, sessions, companies and clients.

Worker: `learn-mcp-step-04`. KV namespace for notes: `learn-mcp-step-04-notes`. D1 sign-in database: `learn-mcp-step-04-auth`. Nothing is shared with steps 01 to 03.

## How a client signs in

1. `/mcp` without a token answers **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. That document names this server's auth server (`/api/auth`), whose metadata advertises Client ID Metadata Documents (CIMD) and, as a fallback, Dynamic Client Registration.
3. The client sends the user to `/sign-in` (email and password), then `/select-company` (only if they belong to two or more companies), then `/consent` (Allow).
4. The client gets a short-lived JWT access token (audience = this `/mcp`, with the chosen company in a `stockroom/org_id` claim) and a refresh token.
5. On every `/mcp` call the server checks the token, then looks up the user's membership and role in D1. A removed user gets 403; a demoted user loses admin rights on the next call.

Which registration each client used:
- **Claude:** CIMD, client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`.
- **ChatGPT:** CIMD, client ID `https://chatgpt.com/oauth/client.json` (the consent page showed "chatgpt.com").
- **Tests and the MCP Inspector:** Dynamic Client Registration.

CIMD documents are fetched only from an allow-list (`claude.ai`, `claude.com`, `chatgpt.com`), over HTTPS, with redirects refused.

## Companies, roles and private notes

- Every new user gets a personal company and is its **admin**. Roles are `admin` and `member`.
- The company comes **only** from the verified token, and the role **only** from the database. No tool takes a user or company ID.
- Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and listing asks KV only for the caller's prefix, so a user can't read, list, delete or open another user's note, even in the same company. Another user's note ID is simply "not found".
- `list_company_members` is admin-only. A member gets a tool error starting "403 Forbidden: only company admins…".

## Files added in this step

- `src/auth/create-auth.ts`: the Better Auth config (email and password, `jwt()`, `organization()`, `mcp()`, `cimd()`, the personal-company hook).
- `src/auth/cimd-fetch.ts`: the allow-listed CIMD fetcher.
- `src/auth/pages.ts`: the sign-in, choose-company and consent pages.
- `src/auth/identity.ts`: turns a verified token into `{ userId, orgId, role }`, with `getIdentity()` for tool handlers.
- `src/auth/members.ts` and `src/tools/list-company-members.ts`: the admin-only members tool.
- `migrations/0001_better_auth.sql`: Better Auth's tables, generated with `npx auth generate`.
- `test/auth.test.ts`, `test/tenancy.test.ts`: the 401/403 guard, identity, private notes and the admin-only check.

## How to run it

```bash
npm install
cp .dev.vars.example .dev.vars   # then put a new random BETTER_AUTH_SECRET in it
npm run db:migrate:local
npm run dev                      # http://localhost:8787/mcp
npm test                         # 39 tests, in the Workers runtime
npm run deploy
```

Production secret: `BETTER_AUTH_SECRET`, set with `wrangler secret put` (different from the local one).

## Testing in the clients

- **Claude (Claude Desktop):** added as a custom connector, signed in with a new account, then saved a note, listed it and listed the company members (admin). See `claude.png`.
- **ChatGPT:** added `stockroom-notes` to the ChatGPT desktop app as a custom MCP server (Streamable HTTP, OAuth). ChatGPT signed in through its own CIMD (`chatgpt.com`), the app loaded all 5 tools, and the Worker's logs showed ChatGPT's requests. See `chatgpt.png`. I could not finish a tool call from ChatGPT: the account I used was borrowed and already had other notes connectors (Stockroom Step 03 and another student's server), and ChatGPT kept choosing those. I removed my connector from that account afterwards and will repeat the test when I have my own ChatGPT account.

## Project defence

Video: optional for this step per instructor, not recorded.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** An MCP server can ask users to sign in with OAuth. Without a token it returns 401, Claude then opens a sign-in page, and every user only sees their own notes because the KV key includes their company and user ID.
- **What was hard and how I got past it:** Testing in ChatGPT was hard because the account I used already had other notes connectors and ChatGPT kept choosing them. I tested fully in Claude Desktop instead and wrote down what happened in ChatGPT.
- **What I will learn next on my own:** I want to understand OAuth tokens better (audience, expiry, refresh tokens) and repeat the ChatGPT test with my own account.
