import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { firstText, money, useStockroomWidget } from "../shared/useStockroomWidget";

/** open_order_form's structuredContent: the company's customers and products. */
interface Choices {
  customers: Array<{ name: string; city: string }>;
  products: Array<{ name: string; list_price: number }>;
}
interface Line {
  product: string;
  quantity: number;
}
interface Created {
  order_ref: string;
  order_date: string;
  customer: string;
  total: number;
}

function OrderForm() {
  const w = useStockroomWidget<Choices>("stockroom-order-form");
  const [customer, setCustomer] = useState(""); // "name|city"
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);

  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const { customers, products } = w.data;
  const price = new Map(products.map((p) => [p.name, p.list_price]));
  const estimate = lines.reduce((s, l) => s + (price.get(l.product) ?? 0) * l.quantity, 0);
  const chosen = new Set(lines.map((l) => l.product));
  const ready = customer !== "" && lines.length > 0 && lines.every((l) => l.product && l.quantity >= 1);

  function setLine(i: number, patch: Partial<Line>) {
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }

  // Saves through the host: app.callServerTool runs create_order on our
  // server with the user's own token. The server finds the company from that
  // token (never from this form), prices each line itself and saves the order
  // in one transaction, so a changed form can't touch another company's data.
  async function submit() {
    if (!w.app || !ready) return;
    const [name, city] = customer.split("|");
    setSaving(true);
    w.setToolError(null);
    try {
      const result = await w.app.callServerTool({
        name: "create_order",
        arguments: { customer: name, city, items: lines },
      });
      if (result.isError) {
        w.setToolError(firstText(result) ?? "The order was not saved.");
        return;
      }
      const order = result.structuredContent as unknown as Created;
      setCreated(order);
      // Tell the model what happened, so the conversation knows about the
      // new order. Standard MCP Apps call; a host may ignore it.
      await w.app
        .updateModelContext({ content: [{ type: "text", text: firstText(result) ?? `Created order ${order.order_ref}.` }] })
        .catch(() => {});
    } catch (err) {
      w.setToolError(err instanceof Error ? err.message : "The order was not saved.");
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <div className="wrap">
        <h1>Order saved</h1>
        <p className="ok" role="status">
          {created.order_ref} for {created.customer} on {created.order_date}, total {money(created.total)}.
        </p>
        <button
          onClick={() => {
            setCreated(null);
            setLines([{ product: "", quantity: 1 }]);
          }}
        >
          New order
        </button>
      </div>
    );
  }

  return (
    <div className="wrap">
      <h1>New order</h1>
      <label htmlFor="customer">Customer</label>
      <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)}>
        <option value="">Choose a customer…</option>
        {customers.map((c) => (
          <option key={c.name + c.city} value={`${c.name}|${c.city}`}>
            {c.name} ({c.city})
          </option>
        ))}
      </select>

      <label>Products</label>
      {lines.map((l, i) => (
        <div className="row" key={i} style={{ marginBottom: 6 }}>
          <select aria-label={`Product ${i + 1}`} value={l.product} onChange={(e) => setLine(i, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {products.map((p) => (
              <option key={p.name} value={p.name} disabled={chosen.has(p.name) && p.name !== l.product}>
                {p.name} ({money(p.list_price)})
              </option>
            ))}
          </select>
          <input
            aria-label={`Quantity ${i + 1}`}
            type="number"
            min={1}
            max={10000}
            value={l.quantity}
            onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(10000, Number(e.target.value) || 1)) })}
            style={{ width: 80 }}
          />
          {lines.length > 1 && (
            <button aria-label={`Remove line ${i + 1}`} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
              Remove
            </button>
          )}
        </div>
      ))}
      <div className="row" style={{ marginTop: 8 }}>
        <button onClick={() => setLines([...lines, { product: "", quantity: 1 }])} disabled={lines.length >= 20}>
          Add line
        </button>
        <span className="muted">Estimate {money(estimate)} (the server prices the order)</span>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" onClick={submit} disabled={!ready || saving}>
          {saving ? "Saving…" : "Create order"}
        </button>
      </div>
      {w.toolError && <p className="error" role="alert">{w.toolError}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
