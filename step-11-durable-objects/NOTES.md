**Live MCP URL:** https://learn-mcp-step-11.wajeeha-mcp-2.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

## What I built

- **`UserState` Durable Object** (`src/state/`), one per signed-in user in a company. It holds the user's draft order and their count of write calls in its own SQLite storage.
  - **Name:** `org:<orgId>:user:<userId>`, built from the verified token and never from tool input. The same user in two companies gets two separate objects.
  - **Only ids, quantities, dates and times are stored.** Names and prices are read from Neon whenever the draft is shown.
  - **The `/mcp` handler stays stateless.** The tools call the object the same way they call Neon.
- **Four draft tools:**
  - `add_to_draft` sets a product's quantity instead of adding to it, so repeating a call does no harm. Quantity 0 takes the product off.
  - `view_draft` only reads. It shows today's prices and what the draft still needs.
  - `clear_draft` throws the draft away.
  - `submit_draft` places the order with the same logic as `create_order`, and clears the draft only after the order is saved.
- **One draft can't become two orders:** each draft has an id that is saved with its order. If the reply is lost, the draft stays locked, and calling `submit_draft` again finds the saved order instead of adding another.
- **Migration 0014 (`orders.draft_id`):** optional, and unique in each company. Applied to the step-11 branch, in both the shared database and `stockroom_enterprise`.
- **Rate limit:** at most 20 write-tool calls per user in any 60 seconds. All nine write tools check it first, and the error says how many seconds to wait. Refused calls don't count. If the count can't be checked, the write is refused.
- **Alarm:** a draft left untouched for 24 hours is cleared. When no requests arrive, the object leaves memory and uses no compute time, but its storage and alarm stay. The alarm wakes it, so the user doesn't have to come back.
- **Tests:** full suite 424 of 424 in 36 files, before deploying. They show that:
  - the same user ID in two companies never shares an object
  - exactly 20 of 25 simultaneous calls get through
  - a lost reply, a failed save or several submits at once still give one order

## Setup that differs from earlier steps

- **Second Neon project:** the first project had reached its limit of 10 branches. The `step-11` branch is in a new project, `learn-mcp-2`, with the numbered migrations applied from the start instead of being copied from step 10's branch. Local work and tests still use `step-09-dev` in the first project.
- **Second Cloudflare account:** the first account was at its free Hyperdrive limit. Step 11 has its own Worker, D1, KV and Hyperdrive configs on a second free account, which is why its URL says `wajeeha-mcp-2`. Earlier steps stay live on the first account, unchanged.
- **Longer limits on two slow tests:** only the time allowed changed, not what they check. Each call opens a new connection to a distant test database.
  - The cross-tenant test takes about 6 minutes, so its limit went from 5 to 10 minutes.
  - One company settings test takes about 20 seconds, so its limit went from 30 to 60 seconds.
- **OneDrive and the typecheck:** this clone is inside OneDrive, which tagged the files after syncing them.
  - **Build:** Node then reported ordinary files as links, and the build refused a skill file. I fixed that in `scripts/skill-files.ts`, and the same weakness in `test/node/tier-blind.test.ts`. After that fix I reran only the affected tests, not the full suite.
  - **Typecheck:** `npm run typecheck` can fail in this folder with "No inputs were found", because TypeScript skips the tagged files. The same code passes in a copy outside OneDrive. Moving the clone out of OneDrive would solve it.

## Testing in the clients

- **Claude, one company on the shared tier** (14 December 2026, connector "Wajeeha step 11"):
  - **Draft over four messages** for Blue Harbor Cafe:
    1. 2 office chairs: 298.00
    2. 5 USB-C cables added: 345.50
    3. changed to 3 USB-C cables, plus 1 HDMI cable: 340.50
    4. HDMI cable taken off: 326.50
  - **Submit:** placed as SO-2026-0001 for 326.50. The draft was then empty, and the order was listed once.
  - **Rate limit:** of 40 `clear_draft` calls, 20 worked and 20 were refused, starting at exactly call 21. The first refusal said to wait 45 seconds.
  - Screenshots: `claude.png` (submitted), `claude-draft-1-start.png`, `claude-draft-2-add.png`, `claude-draft-3-change.png`, `claude-draft-4-review.png`, `claude-order-saved.png`, `claude-rate-limit.png`.
- **What I observed:**
  - **"Parallel" calls weren't simultaneous:** the wait went down from 45 seconds on the first refusal to 32 on the last, so the calls arrived one after another. The simultaneous case is proved by the automated tests instead.
  - **An extra chart:** to find the customer's id, Claude called the sales summary first, so a sales chart appeared in the chat.
  - **The 24 hours reached the user:** Claude said by itself that an unchanged draft is cleared after 24 hours.
- **ChatGPT:** not tested. I don't have my own ChatGPT account yet, so there is no `chatgpt.png`.
- **Not tested in a live client:**
  - **A second company.** The cross-tenant tests cover it, on both the shared and the dedicated tier.
  - **The 24-hour alarm.** The tests run it on a draft made to look a day old.

## Practice questions

Practice:

## Reflection

1. What I learned: A Durable Object gives each user their own small storage, so a draft order stays saved between messages while the /mcp handler stays stateless. I also learned that its name must come from the verified company and user, never from tool input.
2. What was hard and how I got past it: I ran out of free limits on Neon and Cloudflare, so I set up a second Neon project and a second Cloudflare account without touching my earlier steps. My laptop also went to sleep during the tests and they failed, so I kept it awake and ran them again until they passed.
3. What I will learn next on my own: I want to understand when to use a Durable Object, KV or Postgres, and try a small Durable Object example of my own.