**Live MCP URL:** https://learn-mcp-step-09.wajeeha-mcp.workers.dev/mcp

# Step 09 notes: MCP Apps widgets

## What I built

- **Three React widgets** served as `ui://` resources with the standard `@modelcontextprotocol/ext-apps` APIs only (nothing Claude- or ChatGPT-specific):
  - **OrdersTable** linked to `list_orders`, with a Load more button that calls the tool again with the cursor.
  - **SalesChart** linked to `get_sales_summary`, with month, product and customer buttons that call the tool again.
  - **OrderForm** linked to a new `open_order_form` tool. Submitting calls `create_order` through the host, then tells the model the order (every line) with `updateModelContext`.
- **Build:** Vite and React build each widget into one self-contained HTML file. The build runs before dev, test and deploy.
- **Text fallback:** every tool still returns a full text answer, so a client without widgets still works.
- **Tenant isolation:** a widget never holds a company ID. Its tool calls go back to `/mcp` with the user's token, so the server re-checks the company and role on every call.
- **Safety and theming:** names are shown as plain text, never HTML. Colours follow the host's light or dark theme.
- **Model choice:** tool descriptions say which screen each tool shows and when to use another tool.
- **Tests:** full suite 340 of 343 before the first deploy; the 3 failures were Neon timeouts and those files passed 56 of 56 when rerun. After the fixes below, the widget, bundle and cross-tenant tests passed 33 of 33.

## Testing in the clients

- **Claude (claude.ai, dark mode)**, as one company:
  - "Show me our latest orders" showed the orders table (`claude.png`).
  - "Chart our revenue by month" showed the bar chart (`claude-chart.png`).
  - "I want to place a new order" opened the form; I placed order SO-2026-0002 from inside the widget (`claude-form.png`).
  - "What did I just order?" was answered with the products and quantities without placing the order again (`claude-context.png`).
- **Fixes after the first test:** the Date column was misaligned, the chart showed a scrollbar inside its frame, and the model only knew the order total. After fixing them, claude.ai still showed the old widget, because the host caches a widget by its `ui://` address. Each widget's address now includes a hash of its page, so a changed widget gets a new address.
- **ChatGPT:** not tested. I don't have my own ChatGPT account yet.

## Project defence

Video: not recorded yet.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** A tool can show a real screen inside the chat. The widget gets the tool's data from the host, and it calls tools back through the host, so the server still checks the company on every call.
- **What was hard and how I got past it:** After fixing the widgets, Claude kept showing the old ones. I learned the host caches widgets by address, so we added a hash to each address.
- **What I will learn next on my own:** I want to test the widgets in ChatGPT and in light mode, and learn how other apps design screens for chat.