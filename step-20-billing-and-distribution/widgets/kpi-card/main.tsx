import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { KpiStrip } from "../shared/KpiStrip";
import { Status } from "../shared/Status";
import { money, useStockroomWidget } from "../shared/useStockroomWidget";

interface SalesKpiResult {
  currency: string;
  from: string | null;
  to: string | null;
  revenue: number;
  orders: number;
  average_order_value: number;
  active_customers: number;
  previous_revenue: number | null;
  revenue_change_pct: number | null;
  monthly_target: number | null;
  target_attainment_pct: number | null;
  top_product: { name: string; revenue: number; units: number } | null;
  top_customer: { name: string; revenue: number } | null;
}

function KpiCardWidget() {
  const w = useStockroomWidget<SalesKpiResult>("stockroom-kpi-card");
  if (!w.data) {
    return (
      <div className="wrap">
        <Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} />
      </div>
    );
  }

  const d = w.data;
  const periodLabel = d.from && d.to ? `${d.from} to ${d.to}` : d.from ? `From ${d.from}` : d.to ? `Through ${d.to}` : "All recorded orders";
  const deltaText =
    d.revenue_change_pct === null
      ? undefined
      : `${d.revenue_change_pct >= 0 ? "+" : ""}${d.revenue_change_pct.toFixed(1)}% vs prior period`;

  return (
    <div className="wrap">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Sales KPIs ({d.currency})</h1>
        <span className="muted" style={{ fontSize: 12 }}>{periodLabel}</span>
      </div>

      <KpiStrip
        items={[
          { label: "Revenue", value: `${d.currency} ${money(d.revenue)}`, sub: deltaText },
          { label: "Orders", value: String(d.orders) },
          { label: "Avg order", value: `${d.currency} ${money(d.average_order_value)}` },
          { label: "Active customers", value: String(d.active_customers) },
        ]}
      />

      {d.monthly_target !== null && d.target_attainment_pct !== null ? (
        <div className="panel">
          <div className="row" style={{ justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
            <span>Target attainment ({d.currency} {money(d.monthly_target)})</span>
            <strong>{d.target_attainment_pct.toFixed(1)}%</strong>
          </div>
          <div className="progress">
            <div style={{ width: `${Math.min(100, Math.max(0, d.target_attainment_pct))}%` }} />
          </div>
        </div>
      ) : null}

      {(d.top_customer || d.top_product) ? (
        <div className="panel" style={{ fontSize: 12 }}>
          {d.top_customer ? (
            <div><strong>Top customer:</strong> {d.top_customer.name} ({d.currency} {money(d.top_customer.revenue)})</div>
          ) : null}
          {d.top_product ? (
            <div><strong>Top product:</strong> {d.top_product.name} ({d.top_product.units} units, {d.currency} {money(d.top_product.revenue)})</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiCardWidget />
  </StrictMode>,
);
