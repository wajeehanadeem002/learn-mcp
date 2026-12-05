**Live MCP URL:** https://learn-mcp-step-03.wajeeha-mcp.workers.dev/mcp

# Step 03 notes: resources and prompts

The step 2 notes server now offers the same notes three ways:

| Feature | Primitive | Who picks it |
|---|---|---|
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tools | The model |
| `note://{id}` (one per note, markdown) | Resource template | The app or the user (attach a note) |
| `summarize_notes` (optional `tag` = a category) | Prompt | The user (slash menu) |

Files added in this step:
- `src/resources/notes.ts`: the `note://{id}` template. `resources/list` shows up to 100 notes, because this SDK doesn't page `resources/list`; `list_notes` pages through the rest. `resources/read` returns the note as markdown, or a "not found" error, never empty contents.
- `src/prompts/summarize-notes.ts`: the prompt. It only builds a message telling the model to use `list_notes`, `get_note` and the `note://` resources; it reads no data itself.
- `src/index.ts`: `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()` after a successful change.

Worker: `learn-mcp-step-03`. KV namespace: `learn-mcp-step-03-notes` (its own, so step 02's notes are untouched).

## Watching the list-changed notification

Clients learn that the resource list changed through a `subscriptions/listen` stream they hold open (2026-07-28 spec). Try it locally with two terminals in this folder (Git Bash, because of the quoting). First run `npm run dev`.

**Terminal 1: hold a listen stream open.** It prints an `acknowledged` message, then waits.

```bash
curl -N http://localhost:8787/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}}}'
```

**Terminal 2: create a note while the stream is open.**

```bash
curl http://localhost:8787/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Listen demo","body":"Created while a listen stream was open.","customer":"Karachi Foods"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}}}'
```

Terminal 1 then prints `notifications/resources/list_changed`. Stop it with Ctrl+C.

**Why only a stream on the same handler hears it.** `notify` publishes to the handler's in-memory event bus, and each open listen stream subscribes to that bus. The bus lives inside one Worker isolate. Locally there is one isolate, so it always works. Deployed, Cloudflare runs many isolates, and a note created through one isolate isn't announced to a stream held by another. That is fine for this step: clients also re-list resources when they open their picker, so the worst case is a slightly late list, never wrong data. A bus shared across isolates needs shared state, such as a Durable Object (step 11).

**Testing note.** The Workers test runtime won't let one request write to another request's open stream, so the automated test watches the event bus instead: it checks that create and delete publish `resources_list_changed`, and that reads and failed changes publish nothing. The curl demo above covers the full stream.

**The Mcp-Name header.** In the 2026-07-28 transport, `prompts/get` and `resources/read` must repeat the prompt name or resource URI in an `Mcp-Name` header, like `tools/call` does. Without it the server answers `-32020` (headers and body disagree).

## Tool, resource or prompt? A review of every feature

The question for each feature: **who should decide when it is used, and does it change anything?** The model decides on tools, the app or user decides on resources, and the user picks prompts. Anything with a side effect must be a tool.

| Feature | Is | Why it belongs there |
|---|---|---|
| `list_notes` | Tool | The model needs it mid-task: to find an ID before `get_note` or `delete_note`, or to gather notes for a summary. It takes parameters the model chooses (`limit`, `cursor`) and pages through every note, which `resources/list` can't do in this SDK. |
| `get_note` | Tool | The model reads a note when the conversation calls for it ("what did Karachi Foods say?"). That is the model choosing, so a tool. It returns the same data as `note://{id}` on purpose: the tool is for the model, the resource for the user. |
| `create_note` | Tool | It writes data. A resource is read-only and a prompt only builds messages, so anything with a side effect must be a tool. Its annotations (`readOnlyHint: false`, not destructive) tell the client how cautious to be. |
| `delete_note` | Tool | It removes data for good, so it is a tool marked `destructiveHint: true`, which lets clients ask before running it. |
| `note://{id}` | Resource template | A note is reference data with a stable address that a rep wants to **attach on purpose** ("use this note"). The user chooses, not the model, and reading it changes nothing. A template covers every note with one registration. |
| `summarize_notes` | Prompt | A task the user starts by choice ("summarize this week's follow-ups"). It does nothing itself; it gives the model a good starting request that points to the tools and resources. |
| List-changed notification | Neither (a notification) | It isn't a feature anyone picks. It tells clients with an open listen stream that the set of `note://` resources changed, so their picker stays current. |

### What should move or change

1. **Add a per-customer resource: `customer://{name}/notes`.** Stockroom's ask is that reps attach *an account's* notes, but today a rep has to attach them one at a time. A template that returns all notes for one customer as a single markdown document fits the ask better. It stays a resource, because the rep chooses it. It needs a customer index in KV (or Neon from step 5), so it is a suggestion for later, not a change now.
2. **Move `summarize_notes` into a skill in step 10.** It is reusable know-how (how to gather notes and what a good summary contains). As a skill, the model loads it whenever someone asks for a summary, in any client, without the user needing to find a slash command. Keep the prompt until then, for clients that show prompts.
3. **Keep `get_note` and `note://{id}` both.** It looks like duplication, but they serve different deciders. Removing the tool would leave the model unable to read a note unless the user attached it. Removing the resource would leave the user unable to attach one.
4. **Keep `list_notes` as a tool; don't make the resource list the main way to browse.** `resources/list` here returns at most 100 notes in key (ID) order, not newest first. For "show me recent notes", the model should use `list_notes`. If newest-first matters in the picker, the store needs a time-ordered key, which is a store change for a later step.
5. **Nothing should move from tool to resource.** The two read tools take parameters or are needed by the model mid-task, and the two write tools have side effects. `delete_note` gets a proper confirmation (elicitation) in step 16.

## Why MCP prompts are rarely used, and how skills differ

Prompts are still in the spec and not deprecated, but few servers ship them, for three reasons:
- **Discovery depends on the client.** A prompt only helps if the client shows it, usually as a slash command, and clients differ on whether and how they do.
- **The user has to know and pick it.** The model can't decide to use a prompt, so the know-how sits idle unless someone remembers it exists.
- **It only starts a conversation.** A prompt returns messages once; it can't carry longer instructions, scripts or reference files that the model consults while working.

A **skill served over MCP** (step 10) does the job better:
- **Who picks it:** the model, from the skill's short description, when the task calls for it. The user doesn't have to know it exists.
- **When it loads:** only the name and description are visible at first; the full instructions are read with `resources/read` (as a `skill://` resource) when the model decides it needs them, so they cost no context until then.
- **Why it works better across clients:** the model, not the client UI, triggers it. It doesn't depend on the client showing a slash menu or a resource picker, which my own testing below shows varies a lot between clients.

So `summarize_notes` stays small here, and step 10 moves this kind of reusable procedure into a skill.

## Client test results

Tested against the live server, https://learn-mcp-step-03.wajeeha-mcp.workers.dev/mcp.

| Client | Tools | Prompt (`summarize_notes`) | Resource (`note://{id}`) | Screenshot |
|---|---|---|---|---|
| Claude Desktop | Work | **Shown and worked.** It appeared in the **+** menu under Plugins. Running it made Claude call `list_notes`, and it found the "Deploy check" `follow_up` note. | **Not found.** No way to attach a note: it wasn't in the **+** menu, and `@` mentions didn't list it. | `claude.png` (the prompt run) |
| ChatGPT | Not tested | Not tested | Not tested | None |
| claude.ai | Not tested | Not tested | Not tested | None |
| MCP Inspector (Streamable HTTP, live URL) | Not tested | Not tested | **Worked.** It listed the `note://{id}` template, listed the "Deploy check" note under resources, and read it back as `text/markdown`. | `inspector-resources.png` |

**ChatGPT:** not tested, because my account is on the Free plan, so there is no `chatgpt.png`.

**What this shows:** the same server looked different in one client. Claude Desktop surfaced the prompt but not the resources. That is the "client support varies" point from this step's README, seen first-hand. It is also part of why step 10 moves reusable procedures into skills, which the model triggers itself.

## Reflection

- What I learned: An MCP server has three parts: tools (the AI picks them), resources (the user attaches them) and prompts (the user chooses them from a menu).
- What was hard: Claude Desktop did not show a way to attach a note as a resource. I got past it by testing the resource in the MCP Inspector.
-  What I will learn next on my own: How skills over MCP (step 10) replace prompts.
