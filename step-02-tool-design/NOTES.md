**Live MCP URL:** https://learn-mcp-step-02.wajeeha-mcp.workers.dev/mcp

# Step 02 notes: designing good tools

The step 01 server, with its demo tools replaced by a notes toolset for Stockroom's sales reps. Notes are stored in Workers KV (binding `NOTES`), never in the Worker's memory. Still no auth, so every caller shares the same notes until step 4.

| Tool | Input | Returns | Hints |
| --- | --- | --- | --- |
| `list_notes` | `limit` (1 to 50, default 20), `cursor` (optional) | Note summaries without the text, plus `nextCursor` | read-only |
| `get_note` | `id` (a UUID) | The full note | read-only |
| `create_note` | `title` (1 to 100), `body` (1 to 2000), `category` (`call`, `meeting`, `follow_up` or `general`, default `general`), `customer` (optional, up to 100) | The new note, including its ID | writes, not idempotent |
| `delete_note` | `id` (a UUID) | The deleted note's ID and title | destructive |

## How it is built

- `src/notes/store.ts` holds the Zod schemas and is the only code that builds KV keys (`note:<id>`). Each key's metadata stores the note summary, so `list_notes` costs one KV call per page.
- `src/server.ts` still builds a new `McpServer` for every request. It reads the `NOTES` binding from `cloudflare:workers`, because `createMcpHandler`'s factory gets no `env` argument.
- `src/tools/` has one file per tool, plus `errors.ts`. Every failure is returned as `isError` with a next step, and nothing throws. A KV failure is logged, and the reply says whether anything changed.
- `src/tools/bad/save.ts` is a deliberately bad version of `create_note`. It is not registered. See [tool-comparison.md](tool-comparison.md) for why the good version gets called correctly more often.

**Why not memory:** each request gets a fresh server, Cloudflare runs many copies of the Worker in different locations, and it stops idle copies and replaces them on every deploy. A note held in a variable would vanish or show up in only one copy. KV is shared by all copies, but a change can take up to a minute to reach every location.

## Run it locally

All commands run from inside `step-02-tool-design/`.

```powershell
npm install
npm run dev
```

The server listens at `http://localhost:8787/mcp`, with a local simulated KV. To inspect it, run this in a second terminal, then choose **Streamable HTTP** and that URL, and click **Connect**:

```powershell
npx @modelcontextprotocol/inspector@2.17.0
```

## Test it

```powershell
npm test
npm run typecheck
```

17 tests run inside the Workers runtime:

1. The stateless checks from step 01, now using `create_note` and `list_notes`.
2. `tools/list` shows exactly the four notes tools, each with a title, an output schema and the right hints.
3. A note survives across separate requests (create, get, list, delete), which only works because it is in KV.
4. Paging through notes with a cursor.
5. Errors: a missing note, six kinds of bad input, a cursor that returns nothing, a broken stored value, and a failed save. Each one is a tool error with a hint for the model, never a protocol error.

## Deploy it

Create the KV namespace once and paste its id into `wrangler.jsonc`:

```powershell
npx wrangler kv namespace create NOTES
```

```powershell
npm run deploy
```

The Worker is `learn-mcp-step-02`. Its MCP URL is the one at the top of this file.

## Connected clients

### Claude (claude.ai and Claude Desktop)

A custom connector with **No sign-in**. See `claude.png`.

| # | Prompt | Expected | Result |
| --- | --- | --- | --- |
| 1 | Note a call with Ali at Karachi Foods | `create_note`, category `call` | ✅ Right tool |
| 2 | Log a follow-up for Lahore Grocers | `create_note`, category `follow_up` | ✅ Right tool |
| 3 | "What notes do I have so far?" | `list_notes` | ✅ Right tool |
| 4 | "What exactly did Ali from Karachi Foods want?" | `list_notes`, then `get_note` | ❌ Answered from the earlier list and did not call `get_note` |
| 5 | Delete the Lahore Grocers reminder | `list_notes`, then `delete_note` | ✅ Deleted only the Lahore Grocers note. No approval prompt appeared, because the chat was in Auto mode |

- **Prompt 4:** the model reused the summaries it already had from prompt 3 instead of reading the full note, even though `list_notes` doesn't return the note text.
- **Prompt 5:** the missing approval prompt came from the chat's Auto mode, not from the server. `delete_note` is still marked `destructiveHint: true`.

### ChatGPT

Not tested. My ChatGPT account is on the Free plan, which cannot add a custom MCP server, so there is no `chatgpt.png`.

## What I learned (gotchas)

- **KV namespace id.** The wrangler config needs the real namespace id before `npm run deploy`. `npm run dev` and the tests use a local simulated namespace, so they work without it.
- **Local KV is not the real thing.** With a made-up cursor, local KV returns an empty page, while deployed KV rejects it. `list_notes` handles both, but only the deployed server showed the second case.
- **Schema messages reach the model.** The SDK sends Zod's error messages back as tool errors, so each schema message says how to fix the input.
- **First test run.** The very first `npm test` after a fresh install failed two tests in both step 01 and step 02, then passed every run after that.

## Reflection
- What I learned: The AI chooses a tool only from its name, description and schema, so clear descriptions and tight rules matter.
- What was hard: Saving the screenshot in the right folder and understanding KV. I got past it by going one small step at a time.
- What I will learn next on my own: How Workers KV works and why it can take a minute to update.



