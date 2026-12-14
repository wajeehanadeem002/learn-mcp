import { useEffect, useState } from "react";
// Types only: erased when bundled, so no server code reaches the browser, and
// the table can never disagree with list_orders about a field's name.
import type { OrderPage, OrderRow } from "../../src/sales/orders";
import { describeFilters, formatCount, formatMoney } from "../shared/format";
import { ErrorMessage, Waiting } from "../shared/Status";
import { callTool, useWidget } from "../shared/useWidget";

type ListOrdersArgs = { from: string; to: string; customer: string; product: string; limit: number };

/**
 * The orders table for list_orders. The first page arrives with the tool's
 * result; "Load more" asks list_orders for the next page itself, through the
 * host, with the same filters and the cursor the server gave out.
 */
export function OrdersTable() {
  const { app, connectError, args, result } = useWidget<ListOrdersArgs, OrderPage>("Stockroom orders table");
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [matching, setMatching] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new result from the model (a new call) replaces whatever was shown.
  useEffect(() => {
    if (!result?.ok) return;
    setOrders(result.data.orders);
    setNext(result.data.next_cursor);
    setMatching(result.data.matching);
    setMoreError(null);
  }, [result]);

  if (!result) return <main><Waiting connectError={connectError} what="orders" /></main>;
  if (!result.ok) return <main><ErrorMessage text={result.error} /></main>;

  async function loadMore() {
    if (!app || !next) return;
    setLoading(true);
    setMoreError(null);
    // Only the filters the model used, plus the cursor: never a company or user.
    const page = await callTool<OrderPage>(app, "list_orders", { ...args, cursor: next });
    setLoading(false);
    if (!page.ok) return setMoreError(page.error);
    setOrders((shown) => [...shown, ...page.data.orders]);
    setNext(page.data.next_cursor);
  }

  const filters = describeFilters(args);
  const of = matching !== null ? ` of ${formatCount(matching)}` : "";

  return (
    <main>
      {orders.length === 0 ? (
        <p className="muted">No orders match{filters ? ` ${filters}` : ""}.</p>
      ) : (
        <table>
          <caption>
            <h1>Orders</h1>
            <span className="muted small">
              {filters ? `${filters} · ` : ""}showing {formatCount(orders.length)}
              {of}, newest first
            </span>
          </caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_ref}>
                <th scope="row">{o.order_ref}</th>
                {/* Left-aligned like its header: dates are all one width, so
                    they line up without right-aligning. */}
                <td className="date">{o.ordered_on}</td>
                <td>{o.customer}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{formatMoney(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="row footer">
        {next && (
          <button type="button" onClick={loadMore} disabled={loading || !app}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        <span role="status" className="muted small">
          {loading ? "Loading the next page…" : !next && orders.length > 0 ? "That's every matching order." : ""}
        </span>
      </div>
      {moreError && <ErrorMessage text={moreError} />}
    </main>
  );
}
