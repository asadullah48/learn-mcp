import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { money, useStockroomWidget } from "../shared/useStockroomWidget";

/** get_sales_summary's structuredContent: rows with a label column and `revenue`. */
interface Summary {
  group_by: "month" | "product" | "customer";
  rows: Array<Record<string, unknown>>;
}

const WIDTH = 560;
const BAR = 22; // height of one bar, in px
const GAP = 6;
const LABEL = 150; // room for the label on the left

/**
 * A plain SVG bar chart (no chart library), so the bundle stays small and
 * works inside the host's sandbox. One horizontal bar per group.
 */
function SalesChart() {
  const w = useStockroomWidget<Summary>("stockroom-sales-chart");
  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;

  const { group_by, rows } = w.data;
  // The label column is named after the grouping: month, product or customer.
  const bars = rows.map((r) => ({ label: String(r[group_by] ?? "?"), value: Number(r.revenue ?? 0) }));
  const max = Math.max(1, ...bars.map((b) => b.value));
  const height = bars.length * (BAR + GAP);
  const title = `Sales by ${group_by}`;

  return (
    <div className="wrap">
      <h1>{title}</h1>
      {bars.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <>
          <svg viewBox={`0 0 ${WIDTH} ${height}`} width="100%" role="img" aria-label={`${title}, ${bars.length} bars`}>
            {bars.map((b, i) => {
              const y = i * (BAR + GAP);
              const len = ((WIDTH - LABEL - 80) * b.value) / max;
              return (
                <g key={b.label + i}>
                  <text x={LABEL - 8} y={y + BAR * 0.7} textAnchor="end" fill="currentColor" fontSize="12">
                    {b.label.length > 22 ? b.label.slice(0, 21) + "…" : b.label}
                  </text>
                  <rect className="bar" x={LABEL} y={y} width={Math.max(1, len)} height={BAR} rx="3" />
                  <text x={LABEL + len + 6} y={y + BAR * 0.7} fill="currentColor" fontSize="12">
                    {money(b.value)}
                  </text>
                </g>
              );
            })}
          </svg>
          {/* The same numbers as a table, for screen readers. */}
          <table className="sr-only">
            <caption>{title}</caption>
            <tbody>
              {bars.map((b, i) => (
                <tr key={i}>
                  <th scope="row">{b.label}</th>
                  <td>{money(b.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">Total {money(bars.reduce((s, b) => s + b.value, 0))}</p>
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
