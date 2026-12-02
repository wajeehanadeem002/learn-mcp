# Bad tool vs good tool: `save` vs `create_note`

Both tools do the same job: save a note to the `NOTES` KV namespace. The bad one is [`src/tools/bad/save.ts`](src/tools/bad/save.ts) (not registered, so it never ships). The good one is [`src/tools/create-note.ts`](src/tools/create-note.ts).

The model never reads the code. All it sees is what `tools/list` sends it:

**`save`**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "data": { "type": "string" }, "type": { "type": "string" } },
    "required": ["data"]
  }
}
```

**`create_note`** (trimmed)

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new account note, for example after a call or visit with a customer. Use this when the user asks to note, record, log or remember something. Each call creates a separate note and returns its ID; it never changes an existing note.",
  "inputSchema": {
    "properties": {
      "title":    { "type": "string", "minLength": 1, "maxLength": 100, "description": "A short title… e.g. 'Price list for Karachi Foods'." },
      "body":     { "type": "string", "minLength": 1, "maxLength": 2000, "description": "The note text…" },
      "category": { "enum": ["call", "meeting", "follow_up", "general"], "default": "general", "description": "call: a phone or video call. …" },
      "customer": { "type": "string", "maxLength": 100, "description": "The customer account the note is about…" }
    },
    "required": ["title", "body"]
  },
  "outputSchema": { "…": "id, title, body, category, customer, createdAt" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Why the good version gets called correctly more often

A tool call can go wrong in three places: the model **picks** the wrong tool (or none), it **fills in** the arguments wrongly, or it **can't use the result**. The good design closes each one.

| | Bad: `save` | Good: `create_note` | Why it matters |
|---|---|---|---|
| **Picking the tool** | Name only. "Save" could mean a note, a file, a draft or a setting | The name says the object and the action. The description says when to use it ("note, record, log or remember") | The model matches the user's words against the name and description. With nothing to match, it guesses, or skips the tool and only replies in chat |
| **Telling tools apart** | Nothing to separate it from any future "update" or "edit" tool | "Never changes an existing note" | With several tools, the description is what keeps the model off the wrong one |
| **Filling in arguments** | One free-text `data` string the model must fill with JSON it has to invent | Named fields with descriptions and examples | The model fills in what the schema shows it. Separate `title` and `body` fields are easy to get right. A JSON string with an unknown layout inside another string isn't |
| **Allowed values** | `type` accepts any string: "Call", "phone", "call-log"… | `category` is an enum with four values and a default | An enum turns a guess into a choice, and the data stays consistent, so later filters and reports work |
| **Limits** | None. Empty or 50 KB notes are accepted | Required, non-empty, length limits | Bad calls fail at the door, before they become bad data |
| **When the call is wrong** | `JSON.parse` throws. The model gets an opaque failure with no next step | The SDK returns the schema's own message, e.g. "category must be one of: call, meeting, follow_up, general. Use general if none fits." | A message that names the fix lets the model correct itself and retry on the next call, without bothering the user |
| **Using the result** | A bare `"ok"` | The text includes the new ID, and the structured content holds the full note | Without the ID, "now delete that note" is impossible. The model would have to search for what it just made |
| **Safety hints** | No annotations, so clients must assume it might delete things | Says it writes but never overwrites, and isn't safe to retry | Clients use these hints to choose approval prompts (see prompt 4). A missing hint means either too many prompts or, in a careless client, too few |
| **Data it leaves behind** | Stores whatever arrived, unchecked. `list_notes` skips it and `get_note` reports a storage fault | Stores only a validated `Note` | One sloppy write breaks the good tools later. Tight input protects every tool that reads the data |

## The takeaway

A tool's name, description and schema are a prompt, and they're the only prompt the model gets about your tool. `save` makes the model guess at all three stages. `create_note` removes the guesses: the words that match the user's request, the fields to fill, the values allowed, the fix when something's wrong, and the ID to use next.

**Try it yourself:** register `registerBadSave` in `createServer()` for a few minutes. Ask Claude to "note that I called Ali at Karachi Foods about Friday's price list" and compare its call with the one to `create_note`. Then remove it again before you deploy.
