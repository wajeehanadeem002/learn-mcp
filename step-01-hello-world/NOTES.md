**Live MCP URL:** https://learn-mcp-step-01.wajeeha-mcp.workers.dev/mcp

# Step 01 notes: a minimal remote MCP server

A stateless MCP server on Cloudflare Workers with two read-only tools, served over Streamable HTTP at `/mcp`, with no auth yet.

| Tool | Input | Returns |
| --- | --- | --- |
| `greet` | `name` (required, 1 to 100 characters) | "Hello, \<name\>! Welcome to Stockroom." |
| `get_time` | `timezone` (optional IANA name, defaults to UTC) | The local time, the UTC offset and the ISO time. An unknown zone returns `isError` with examples |

## How it is built

- `src/index.ts` creates the `createMcpHandler` handler **once**, at module level. It holds no request data.
- `src/server.ts` is the factory the handler calls on **every request**: it builds a new `McpServer` and registers the tools on it. Nothing about a request outlives that request.
- `src/tools/` has one file per tool, each with a Zod input and output schema and annotations (`readOnlyHint`, `idempotentHint`, `openWorldHint`).
- Older-spec clients that send `initialize` are answered statelessly (`legacy: "stateless"`).

## Run it locally

All commands run from inside `step-01-hello-world/`.

```powershell
npm install
npm run dev
```

The server listens at `http://localhost:8787/mcp`. To inspect it, run this in a second terminal, then choose **Streamable HTTP** and that URL, and click **Connect**:

```powershell
npx @modelcontextprotocol/inspector@2.17.0
```

## Test it

```powershell
npm test
npm run typecheck
```

The tests run inside the Workers runtime (`@cloudflare/vitest-plugin`):

1. 20 concurrent `greet` calls each get back their own name.
2. Every request builds its own `McpServer`. This test fails if the server is shared, whether it is cached in `createServer` or created once in `index.ts`.
3. Paths other than `/mcp` return 404.

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

The Worker is `learn-mcp-step-01`. Its MCP URL is the one at the top of this file.

## Connected clients

- claude.ai and Claude Desktop: a custom connector with **No sign-in**. See `claude.png`.
- ChatGPT: not tested. My ChatGPT account is on the Free plan, which cannot add a custom MCP server, so there is no `chatgpt.png`.

## What I learned (gotchas)

- **Per-request envelope.** 2026-07-28 requests need the `MCP-Protocol-Version` and `Mcp-Method` headers (plus `Mcp-Name` for `tools/call`) and a `_meta` envelope in the params. Real clients send these; hand-written curl calls must too.
- **Host header.** `createMcpHandler` rejects requests without a `Host` header (DNS-rebinding protection), so a `Request` built in a test must set one.
- **Package renamed.** `@cloudflare/vitest-pool-workers` is now `@cloudflare/vitest-plugin`.
- **A shared server still works today.** A single shared `McpServer` still answered every call correctly, because `greet` only uses its input. The danger arrives in step 4, when tools depend on the signed-in user, so the test counts server instances instead of trusting the answers.
- **First deploy.** It needed a `workers.dev` subdomain, and the new subdomain's TLS certificate took a few minutes to start working.
