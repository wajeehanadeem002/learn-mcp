import type { App } from "@modelcontextprotocol/ext-apps";
import { useId, useState, type FormEvent } from "react";
// Types only, erased when bundled (see OrdersTable.tsx).
import type { CreatedOrder } from "../../src/sales/create-order";
import type { OrderOptions } from "../../src/sales/order-options";
import { formatMoney } from "../shared/format";
import { ErrorMessage, Waiting } from "../shared/Status";
import { callTool, useWidget } from "../shared/useWidget";

type Line = { key: number; productId: string; quantity: string };
const MAX_LINES = 50; // create_order's own limits, so the form never offers more
const MAX_QUANTITY = 10_000;

/**
 * The order form for open_order_form. The customers and products arrive with
 * the tool's result; submitting calls create_order through the host. The
 * server prices the order and checks every id against the caller's company
 * again, so the form only collects choices: it never decides a price or a
 * company.
 */
export function OrderForm() {
  const { app, connectError, result } = useWidget<Record<string, never>, OrderOptions>("Stockroom order form");

  if (!result) return <main><Waiting connectError={connectError} what="order form" /></main>;
  if (!result.ok) return <main><ErrorMessage text={result.error} /></main>;
  if (result.data.customers.length === 0 || result.data.products.length === 0) {
    return <main><p className="muted">This company has no customers or no products yet, so there's nothing to order.</p></main>;
  }
  return <Form app={app} options={result.data} />;
}

function Form({ app, options }: { app: App | null; options: OrderOptions }) {
  const id = useId();
  const [customerId, setCustomerId] = useState("");
  const [lines, setLines] = useState<Line[]>([{ key: 0, productId: "", quantity: "1" }]);
  const [nextKey, setNextKey] = useState(1);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  const price = new Map(options.products.map((p) => [String(p.id), Number(p.list_price)]));
  const chosen = new Set(lines.map((l) => l.productId).filter(Boolean));
  const estimate = lines.reduce((sum, l) => sum + (price.get(l.productId) ?? 0) * (Number(l.quantity) || 0), 0);
  const complete =
    customerId !== "" &&
    lines.every((l) => l.productId !== "" && Number.isInteger(Number(l.quantity)) && Number(l.quantity) >= 1 && Number(l.quantity) <= MAX_QUANTITY);

  const update = (key: number, change: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...change } : l)));

  function addLine() {
    setLines((ls) => [...ls, { key: nextKey, productId: "", quantity: "1" }]);
    setNextKey((k) => k + 1);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || !complete || sending) return;
    setSending(true);
    setError(null);
    const reply = await callTool<CreatedOrder>(app, "create_order", {
      customer_id: Number(customerId),
      lines: lines.map((l) => ({ product_id: Number(l.productId), quantity: Number(l.quantity) })),
    });
    setSending(false);
    if (!reply.ok) return setError(reply.error);
    setCreated(reply.data);
    await tellTheModel(app, reply.data);
  }

  function startAgain() {
    setCreated(null);
    setCustomerId("");
    setLines([{ key: nextKey, productId: "", quantity: "1" }]);
    setNextKey((k) => k + 1);
  }

  if (created) {
    return (
      <main className="stack">
        <p role="status" className="success">
          <strong>Order {created.order_ref} placed</strong> for {created.customer.name} on {created.ordered_on}, total{" "}
          {formatMoney(created.total)}.
        </p>
        <table>
          <caption className="sr-only">Lines of order {created.order_ref}</caption>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Qty</th>
              <th scope="col" className="num">Unit price</th>
              <th scope="col" className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {created.lines.map((l) => (
              <tr key={l.line_no}>
                <th scope="row">{l.product}</th>
                <td className="num">{l.quantity}</td>
                <td className="num">{formatMoney(l.unit_price)}</td>
                <td className="num">{formatMoney(l.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div>
          <button type="button" onClick={startAgain}>Place another order</button>
        </div>
      </main>
    );
  }

  return (
    <main>
      <form className="stack" onSubmit={submit} aria-describedby={`${id}-note`}>
        <h1>New order</h1>

        <label className="stack" style={{ gap: 4 }}>
          Customer
          <select required value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}, {c.city}
              </option>
            ))}
          </select>
        </label>
        {options.customers_total > options.customers.length && (
          <p className="muted small">Showing the first {options.customers.length} of {options.customers_total} customers.</p>
        )}

        <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>Products</legend>
          {lines.map((line, i) => (
            <div className="row" key={line.key}>
              <label>
                <span className="sr-only">Product {i + 1}</span>
                <select required value={line.productId} onChange={(e) => update(line.key, { productId: e.target.value })}>
                  <option value="">Choose a product…</option>
                  {options.products.map((p) => (
                    // Each product once per order, as create_order requires.
                    <option key={p.id} value={p.id} disabled={chosen.has(String(p.id)) && line.productId !== String(p.id)}>
                      {p.name} · {formatMoney(p.list_price)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span className="sr-only">Quantity of product {i + 1}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_QUANTITY}
                  step={1}
                  required
                  value={line.quantity}
                  onChange={(e) => update(line.key, { quantity: e.target.value })}
                  style={{ width: 90 }}
                />
              </label>
              {lines.length > 1 && (
                <button type="button" onClick={() => setLines((ls) => ls.filter((l) => l.key !== line.key))} aria-label={`Remove product ${i + 1}`}>
                  Remove
                </button>
              )}
            </div>
          ))}
          {lines.length < Math.min(MAX_LINES, options.products.length) && (
            <div>
              <button type="button" onClick={addLine}>Add a product</button>
            </div>
          )}
        </fieldset>

        <p id={`${id}-note`} className="muted small" style={{ margin: 0 }}>
          About {formatMoney(estimate.toFixed(2))} at today's list prices. The order is priced by the server when you place it.
        </p>

        {error && <ErrorMessage text={error} />}

        <div className="row">
          <button type="submit" className="primary" disabled={!app || !complete || sending}>
            {sending ? "Placing the order…" : "Place order"}
          </button>
        </div>
      </form>
    </main>
  );
}

/**
 * Lets the model know the order exists, so a follow-up ("email them the
 * total") works and it doesn't place the order a second time.
 * updateModelContext adds it to the model's context without a chat message;
 * if the host doesn't support that, a visible message says the same thing.
 */
async function tellTheModel(app: App, order: CreatedOrder): Promise<void> {
  // Every line, with its id, so the model can answer "what did I just order?"
  // and repeat the order later without looking anything up.
  const lines = order.lines.map(
    (l) => `- ${l.quantity} x ${l.product} (product_id ${l.product_id}) at ${l.unit_price} = ${l.amount}`,
  );
  const text =
    `The user placed order ${order.order_ref} in the order form for ${order.customer.name} (customer_id ${order.customer.id}) ` +
    `on ${order.ordered_on}, total ${order.total}, with ${order.lines.length} line(s):\n${lines.join("\n")}\n` +
    "It is already created: don't call create_order for it again.";
  try {
    await app.updateModelContext({ content: [{ type: "text", text }] });
    return;
  } catch {
    // The host refused or doesn't support it (it throws): fall through to a message.
  }
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  } catch {
    // The order exists and the form shows it; the chat just won't mention it.
  }
}
