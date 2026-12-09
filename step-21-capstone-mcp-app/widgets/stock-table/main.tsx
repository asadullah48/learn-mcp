import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { StatusBadge } from "../shared/StatusBadge";
import { firstText, money, useStockroomWidget } from "../shared/useStockroomWidget";

/** list_stock's structuredContent (see src/server.ts). */
interface StockItem {
  sku: string;
  name: string;
  unit: string;
  supplier: string | null;
  on_hand: number;
  reorder_level: number;
  unit_cost: number;
  stock_value: number;
  status: "out" | "low" | "ok";
}
interface StockPage {
  items: StockItem[];
  nextCursor?: string;
}

function StockTable() {
  const w = useStockroomWidget<StockPage>("stockroom-stock-table");
  const [loading, setLoading] = useState(false);

  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const { items, nextCursor } = w.data;
  const lowOnly = w.input.low_only === true;

  // Both buttons call list_stock again THROUGH THE HOST, so the server checks
  // the token and company on every call: the widget never chooses the company.
  async function reload(args: Record<string, unknown>, append: boolean) {
    if (!w.app) return;
    setLoading(true);
    try {
      const result = await w.app.callServerTool({ name: "list_stock", arguments: args });
      if (result.isError) {
        w.setToolError(firstText(result) ?? "Could not load stock.");
        return;
      }
      const next = result.structuredContent as unknown as StockPage;
      w.setData(append ? { items: [...items, ...next.items], nextCursor: next.nextCursor } : next);
    } catch (err) {
      w.setToolError(err instanceof Error ? err.message : "Could not load stock.");
    } finally {
      setLoading(false);
    }
  }

  const value = items.reduce((s, i) => s + i.stock_value, 0);
  const attention = items.filter((i) => i.status !== "ok").length;
  return (
    <div className="wrap">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>{lowOnly ? "Low stock" : "Stock"}</h1>
        <button onClick={() => reload({ ...w.input, cursor: undefined, low_only: !lowOnly }, false)} disabled={loading}>
          {lowOnly ? "Show all" : "Show low only"}
        </button>
      </div>
      {items.length === 0 ? (
        <p className="muted">{lowOnly ? "Nothing is low on stock." : "No products match."}</p>
      ) : (
        <table>
          <caption className="sr-only">Products with stock on hand</caption>
          <thead>
            <tr>
              <th scope="col">SKU</th>
              <th scope="col">Product</th>
              <th scope="col" className="num">On hand</th>
              <th scope="col" className="num">Reorder at</th>
              <th scope="col">Status</th>
              <th scope="col">Supplier</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.sku}>
                <td>{i.sku}</td>
                <td>{i.name}</td>
                <td className="num">
                  {i.on_hand} {i.unit}
                </td>
                <td className="num">{i.reorder_level}</td>
                <td>
                  <StatusBadge status={i.status} />
                </td>
                <td>{i.supplier ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row" style={{ marginTop: 8, justifyContent: "space-between" }}>
        <span className="muted">
          {items.length} shown, {attention} need attention, stock value {money(value)}
        </span>
        {nextCursor && (
          <button onClick={() => reload({ ...w.input, cursor: nextCursor }, true)} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
      </div>
      {w.toolError && <p className="error" role="alert">{w.toolError}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
