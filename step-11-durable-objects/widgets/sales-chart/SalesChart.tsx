import { useEffect, useState } from "react";
// Types only, erased when bundled (see OrdersTable.tsx).
import type { GroupBy, SalesSummary } from "../../src/sales/summary";
import { formatCount, formatMoney } from "../shared/format";
import { ErrorMessage, Waiting } from "../shared/Status";
import { callTool, useWidget, type Result } from "../shared/useWidget";

type SummaryArgs = { group_by: GroupBy; from: string; to: string; limit: number };

const GROUPS: { value: GroupBy; label: string }[] = [
  { value: "month", label: "By month" },
  { value: "product", label: "By product" },
  { value: "customer", label: "By customer" },
];

/**
 * The sales chart for get_sales_summary: one bar of revenue per month, product
 * or customer, drawn as plain SVG (a chart library would double the page's
 * weight). The grouping buttons call get_sales_summary again, through the host,
 * over the same dates.
 */
export function SalesChart() {
  const { app, connectError, args, result } = useWidget<SummaryArgs, SalesSummary>("Stockroom sales chart");
  const [shown, setShown] = useState<Result<SalesSummary> | null>(null);
  const [loading, setLoading] = useState(false);
  const [regroupError, setRegroupError] = useState<string | null>(null);

  // A new call from the model replaces what the buttons fetched.
  useEffect(() => {
    setShown(result);
    setRegroupError(null);
  }, [result]);

  if (!shown) return <main><Waiting connectError={connectError} what="sales chart" /></main>;
  if (!shown.ok) return <main><ErrorMessage text={shown.error} /></main>;
  const s = shown.data;

  async function regroup(group_by: GroupBy) {
    if (!app) return;
    setLoading(true);
    setRegroupError(null);
    const { from, to, limit } = args ?? {};
    // The widget calls the tool back through the host (see useWidget.ts).
    const next = await callTool<SalesSummary>(app, "get_sales_summary", { group_by, from, to, limit });
    setLoading(false);
    // On failure keep the chart and its buttons, and say what went wrong, so
    // the user can try again or pick another grouping.
    if (next.ok) setShown(next);
    else setRegroupError(next.error);
  }

  const period = s.from || s.to ? `${s.from ?? "first sale"} to ${s.to ?? "latest sale"}` : "All time";
  const which =
    s.groups > s.rows.length
      ? s.group_by === "month"
        ? `the latest ${s.rows.length} of ${s.groups} months`
        : `the top ${s.rows.length} of ${s.groups} ${s.group_by}s by revenue`
      : `${s.rows.length} ${s.group_by === "month" ? "months" : `${s.group_by}s`}`;

  return (
    <main className="stack">
      <header>
        <h1>Sales · {period}</h1>
        <p className="muted small" style={{ margin: 0 }}>
          Revenue {formatMoney(s.totals.revenue)} · {formatCount(s.totals.orders)} orders · {formatCount(s.totals.units)} units
        </p>
      </header>

      <div className="row" role="group" aria-label="Group sales">
        {GROUPS.map((g) => (
          <button
            key={g.value}
            type="button"
            aria-pressed={s.group_by === g.value}
            disabled={loading || !app}
            onClick={() => regroup(g.value)}
          >
            {g.label}
          </button>
        ))}
        <span role="status" className="muted small">
          {loading ? "Loading…" : ""}
        </span>
      </div>
      {regroupError && <ErrorMessage text={regroupError} />}

      {s.rows.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <>
          <Bars summary={s} caption={`Revenue by ${s.group_by}, ${which}`} />
          <details>
            <summary className="small">Show as a table</summary>
            <table>
              <caption className="sr-only">Revenue by {s.group_by}, {which}</caption>
              <thead>
                <tr>
                  <th scope="col">{s.group_by === "month" ? "Month" : s.group_by === "product" ? "Product" : "Customer"}</th>
                  <th scope="col" className="num">Revenue</th>
                  <th scope="col" className="num">Orders</th>
                  <th scope="col" className="num">Units</th>
                </tr>
              </thead>
              <tbody>
                {s.rows.map((r) => (
                  <tr key={`${r.label}-${r.id ?? ""}`}>
                    <th scope="row">{r.label}</th>
                    <td className="num">{formatMoney(r.revenue)}</td>
                    <td className="num">{formatCount(r.orders)}</td>
                    <td className="num">{formatCount(r.units)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </main>
  );
}

/**
 * Horizontal bars, one per row, scaled to the largest revenue shown.
 *
 * Sized so the host can auto-resize the frame to fit (ext-apps measures the
 * page's height and tells the host). The height is fixed in pixels, so it
 * never depends on the frame's width: a height that follows the width can
 * loop, because a scrollbar narrows the page, which changes the height
 * again. Everything is drawn inside the viewBox (valueWidth leaves room for
 * the largest amount), so nothing spills past the edge and adds a scrollbar.
 */
function Bars({ summary, caption }: { summary: SalesSummary; caption: string }) {
  const rowHeight = 26;
  const labelWidth = 150;
  const valueWidth = 120;
  const width = 560;
  const barSpace = width - labelWidth - valueWidth;
  const max = Math.max(...summary.rows.map((r) => Number(r.revenue)), 0) || 1;
  const height = summary.rows.length * rowHeight;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      // Narrow frames shrink the drawing; wide ones keep it left-aligned at full size.
      preserveAspectRatio="xMinYMin meet"
      role="img"
      aria-labelledby="chart-title"
      // block: an inline SVG sits on a text line and adds a gap under it.
      style={{ display: "block", overflow: "hidden" }}
    >
      <title id="chart-title">{caption}</title>
      {summary.rows.map((r, i) => {
        const y = i * rowHeight;
        const w = Math.max((Number(r.revenue) / max) * barSpace, 2);
        return (
          <g key={`${r.label}-${r.id ?? ""}`}>
            {/* Long names are cut short here; the table under the chart has them in full. */}
            {/* Colours go in style, not the fill attribute: CSS variables (the
                host's theme) are only reliable in CSS, so the bars and labels
                follow light and dark mode. */}
            <text x={labelWidth - 8} y={y + rowHeight / 2} textAnchor="end" dominantBaseline="middle" style={{ fill: "var(--sr-text)" }} fontSize="12">
              {r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label}
            </text>
            <rect x={labelWidth} y={y + 4} width={w} height={rowHeight - 8} rx="3" style={{ fill: "var(--sr-accent)" }}>
              <title>{`${r.label}: ${formatMoney(r.revenue)}`}</title>
            </rect>
            <text x={labelWidth + w + 6} y={y + rowHeight / 2} dominantBaseline="middle" style={{ fill: "var(--sr-text-muted)" }} fontSize="12">
              {formatMoney(r.revenue)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
