import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { StatusBadge } from "../shared/StatusBadge";
import { money, useStockroomWidget } from "../shared/useStockroomWidget";

/** A purchase order, as create_purchase_order and get_purchase_order return it. */
interface PurchaseOrder {
  po_ref: string;
  supplier: string;
  supplier_email: string | null;
  status: string;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  decision_note: string | null;
  received_at: string | null;
  reminders_sent: number;
  status_reason: string | null;
  currency: string;
  total: number;
  lines: { sku: string; name: string; quantity: number; unit_cost: number; line_total: number }[];
}

const STAGES = ["pending_approval", "approved", "received"] as const;

function PoCard() {
  const w = useStockroomWidget<PurchaseOrder>("stockroom-po-card");
  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const po = w.data;
  const reached = STAGES.indexOf(po.status as (typeof STAGES)[number]);
  return (
    <div className="wrap">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>
          {po.po_ref} · {po.supplier}
        </h1>
        <StatusBadge status={po.status} />
      </div>
      {po.supplier_email && <p className="muted" style={{ margin: 0 }}>{po.supplier_email}</p>}
      <ol className="row" style={{ listStyle: "none", padding: 0, margin: "8px 0" }} aria-label="Order progress">
        {STAGES.map((s, i) => (
          <li key={s} className={i <= reached ? "ok" : "muted"}>
            {i <= reached ? "✓" : "○"} {s.replace("_", " ")}
          </li>
        ))}
      </ol>
      <table>
        <caption className="sr-only">Order lines</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Qty</th>
            <th scope="col" className="num">Unit cost</th>
            <th scope="col" className="num">Line total</th>
          </tr>
        </thead>
        <tbody>
          {po.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                {l.name} <span className="muted">({l.sku})</span>
              </td>
              <td className="num">{l.quantity}</td>
              <td className="num">{money(l.unit_cost)}</td>
              <td className="num">{money(l.line_total)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3}>
              Total
            </th>
            <td className="num">
              <strong>
                {po.currency} {money(po.total)}
              </strong>
            </td>
          </tr>
        </tfoot>
      </table>
      {po.status_reason && <p className={po.reminders_sent ? "error" : "muted"}>{po.status_reason}</p>}
      {po.note && <p className="muted">Note: {po.note}</p>}
      {po.decision_note && <p className="muted">Decision note: {po.decision_note}</p>}
      <p className="muted" style={{ fontSize: 12 }}>
        Created {po.created_at.slice(0, 10)}
        {po.decided_at ? ` · decided ${po.decided_at.slice(0, 10)}` : ""}
        {po.received_at ? ` · received ${po.received_at.slice(0, 10)}` : ""}
      </p>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCard />
  </StrictMode>,
);
