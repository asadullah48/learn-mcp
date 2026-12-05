import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { firstText, money, useStockroomWidget } from "../shared/useStockroomWidget";

/** The shape of list_orders' structuredContent (see src/server.ts). */
interface Order {
  order_id: number;
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
}
interface OrdersPage {
  orders: Order[];
  nextCursor?: string;
}

function OrdersTable() {
  const w = useStockroomWidget<OrdersPage>("stockroom-orders-table");
  const [loading, setLoading] = useState(false);

  if (!w.data) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;
  const { orders, nextCursor } = w.data;

  // "Load more" calls list_orders again THROUGH THE HOST with the same filters
  // the model used plus the cursor. The server checks the token and company
  // again on this call: the widget never chooses whose orders it sees.
  async function loadMore() {
    if (!w.app || !nextCursor) return;
    setLoading(true);
    try {
      const result = await w.app.callServerTool({ name: "list_orders", arguments: { ...w.input, cursor: nextCursor } });
      if (result.isError) {
        w.setToolError(firstText(result) ?? "Could not load more orders.");
        return;
      }
      const next = result.structuredContent as unknown as OrdersPage;
      w.setData({ orders: [...orders, ...next.orders], nextCursor: next.nextCursor });
    } catch (err) {
      w.setToolError(err instanceof Error ? err.message : "Could not load more orders.");
    } finally {
      setLoading(false);
    }
  }

  const total = orders.reduce((sum, o) => sum + o.total, 0);
  return (
    <div className="wrap">
      <h1>Orders</h1>
      {orders.length === 0 ? (
        <p className="muted">No orders match.</p>
      ) : (
        <table>
          <caption className="sr-only">Orders, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col">City</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_id}>
                <td>{o.order_ref}</td>
                <td>{o.order_date}</td>
                <td>{o.customer}</td>
                <td>{o.city}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{money(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row" style={{ marginTop: 8, justifyContent: "space-between" }}>
        <span className="muted">
          {orders.length} orders shown, total {money(total)}
        </span>
        {nextCursor && (
          <button onClick={loadMore} disabled={loading}>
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
    <OrdersTable />
  </StrictMode>,
);
