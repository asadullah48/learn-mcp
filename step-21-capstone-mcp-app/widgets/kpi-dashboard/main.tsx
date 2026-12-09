import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { KpiStrip } from "../shared/KpiStrip";
import { Status } from "../shared/Status";
import { StatusBadge } from "../shared/StatusBadge";
import { money, useStockroomWidget } from "../shared/useStockroomWidget";

/** get_inventory_dashboard's structuredContent (see src/server.ts). */
interface Kpis {
  currency: string;
  products: number;
  stock_value: number;
  low_stock: number;
  out_of_stock: number;
  pending_approval: number;
  awaiting_delivery: number;
  overdue_deliveries: number;
  attention: { sku: string; name: string; on_hand: number; reorder_level: number; status: "out" | "low" | "ok" }[];
}

function Dashboard() {
  const w = useStockroomWidget<Kpis>("stockroom-kpi-dashboard");
  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const k = w.data;
  return (
    <div className="wrap">
      <h1>Inventory today</h1>
      <KpiStrip
        items={[
          { label: "Stock value", value: `${k.currency} ${money(k.stock_value)}`, sub: `${k.products} products` },
          { label: "Low stock", value: String(k.low_stock), sub: "at or below reorder level" },
          { label: "Out of stock", value: String(k.out_of_stock) },
          { label: "To approve", value: String(k.pending_approval), sub: "purchase orders" },
          { label: "Awaiting delivery", value: String(k.awaiting_delivery), sub: k.overdue_deliveries ? `${k.overdue_deliveries} overdue` : "none overdue" },
        ]}
      />
      <div className="panel">
        <strong>Needs attention</strong>
        {k.attention.length === 0 ? (
          <p className="muted">Every product is above its reorder level.</p>
        ) : (
          <table>
            <caption className="sr-only">Products that need attention most</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">On hand</th>
                <th scope="col" className="num">Reorder at</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {k.attention.map((a) => (
                <tr key={a.sku}>
                  <td>
                    {a.name} <span className="muted">({a.sku})</span>
                  </td>
                  <td className="num">{a.on_hand}</td>
                  <td className="num">{a.reorder_level}</td>
                  <td>
                    <StatusBadge status={a.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
