import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { firstText, money, useStockroomWidget } from "../shared/useStockroomWidget";

/** open_reorder_form's structuredContent (see src/server.ts). */
interface Line {
  sku: string;
  name: string;
  on_hand: number;
  reorder_level: number;
  suggested_qty: number;
  unit_cost: number;
}
interface Choices {
  currency: string;
  suppliers: { name: string; lead_time_days: number; lines: Line[] }[];
  unassigned: Line[];
}
interface Created {
  po_ref: string;
  status: string;
  total: number;
}

function ReorderForm() {
  const w = useStockroomWidget<Choices>("stockroom-reorder-form");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [created, setCreated] = useState<Record<string, Created>>({});

  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const { currency, suppliers, unassigned } = w.data;
  const quantity = (l: Line) => qty[l.sku] ?? l.suggested_qty;

  // Creates the order THROUGH THE HOST: create_purchase_order runs with the
  // user's own token, prices every line itself and finds the company from
  // the token, so this form can't order for another company or change prices.
  async function order(supplier: string, lines: Line[]) {
    if (!w.app) return;
    const chosen = lines.filter((l) => quantity(l) > 0).map((l) => ({ sku: l.sku, quantity: quantity(l) }));
    if (chosen.length === 0) return;
    setSaving(supplier);
    w.setToolError(null);
    try {
      const result = await w.app.callServerTool({ name: "create_purchase_order", arguments: { supplier, lines: chosen } });
      if (result.isError) {
        w.setToolError(firstText(result) ?? "The purchase order was not created.");
        return;
      }
      const po = result.structuredContent as unknown as Created;
      setCreated({ ...created, [supplier]: po });
      await w.app.updateModelContext({ content: [{ type: "text", text: firstText(result) ?? `Created ${po.po_ref}.` }] }).catch(() => {});
    } catch (err) {
      w.setToolError(err instanceof Error ? err.message : "The purchase order was not created.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="wrap">
      <h1>Reorder</h1>
      {suppliers.length === 0 && <p className="muted">Nothing is low on stock right now.</p>}
      {suppliers.map((s) => {
        const total = s.lines.reduce((sum, l) => sum + quantity(l) * l.unit_cost, 0);
        const done = created[s.name];
        return (
          <div className="panel" key={s.name}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>{s.name}</strong>
              <span className="muted">lead time {s.lead_time_days} days</span>
            </div>
            <table>
              <caption className="sr-only">Low-stock products from {s.name}</caption>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col" className="num">On hand</th>
                  <th scope="col" className="num">Order qty</th>
                  <th scope="col" className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {s.lines.map((l) => (
                  <tr key={l.sku}>
                    <td>
                      {l.name} <span className="muted">({l.sku})</span>
                    </td>
                    <td className="num">
                      {l.on_hand} / {l.reorder_level}
                    </td>
                    <td className="num">
                      <input
                        aria-label={`Order quantity for ${l.name}`}
                        type="number"
                        min={0}
                        max={1000000}
                        value={quantity(l)}
                        disabled={Boolean(done)}
                        onChange={(e) => setQty({ ...qty, [l.sku]: Math.max(0, Math.min(1_000_000, Math.floor(Number(e.target.value) || 0))) })}
                        style={{ width: 80 }}
                      />
                    </td>
                    <td className="num">{money(quantity(l) * l.unit_cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ marginTop: 8, justifyContent: "space-between" }}>
              <span className="muted">
                Estimate {currency} {money(total)}
              </span>
              {done ? (
                <span className="ok" role="status">
                  {done.po_ref} created, waiting for a manager's approval.
                </span>
              ) : (
                <button className="primary" onClick={() => order(s.name, s.lines)} disabled={saving !== null || total === 0}>
                  {saving === s.name ? "Creating…" : "Create purchase order"}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {unassigned.length > 0 && (
        <p className="muted">
          {unassigned.length} low products have no supplier yet ({unassigned.map((u) => u.name).join(", ")}). A manager can set one.
        </p>
      )}
      {w.toolError && <p className="error" role="alert">{w.toolError}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
