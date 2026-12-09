import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { money, useStockroomWidget } from "../shared/useStockroomWidget";

interface PlanResult {
  plan: "free" | "pro" | "team";
  title: string;
  status: "active" | "canceled";
  used: number;
  limit: number;
  month: string;
  resetsOn: string;
  canUpgrade: boolean;
  plans: { plan: string; title: string; monthlyToolCalls: number; priceUsdMonth: number }[];
}

/**
 * Step 20: the company's plan and this month's usage. The Upgrade button
 * holds no payment link: it asks the model to call upgrade_plan, which asks
 * the user to open Stripe Checkout OUTSIDE the chat (or gives a plain link
 * after a typed confirmation). The plan changes only when Stripe's signed
 * webhook arrives, never because of anything this widget does.
 */
function MyPlanWidget() {
  const w = useStockroomWidget<PlanResult>("stockroom-my-plan");
  const [asked, setAsked] = useState<string | null>(null);
  if (!w.data) {
    return (
      <div className="wrap">
        <Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} />
      </div>
    );
  }
  const d = w.data;
  const pct = d.limit > 0 ? Math.min(100, (d.used / d.limit) * 100) : 0;
  const order = ["free", "pro", "team"];
  const higher = d.plans.filter((p) => order.indexOf(p.plan) > order.indexOf(d.plan));

  async function upgrade(plan: { plan: string; title: string }) {
    if (!w.app) return;
    setAsked(plan.title);
    await w.app.sendMessage({ role: "user", content: [{ type: "text", text: `Upgrade our Stockroom plan to ${plan.title} (${plan.plan}).` }] });
  }

  return (
    <div className="wrap">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Plan: {d.title}</h1>
        <span className="muted" style={{ fontSize: 12 }}>{d.status === "canceled" ? "Subscription cancelled" : "Active"}</span>
      </div>
      <div className="panel">
        <div className="row" style={{ justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
          <span>Tool calls in {d.month}</span>
          <strong>
            {money(d.used)} / {money(d.limit)}
          </strong>
        </div>
        <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={d.limit} aria-valuenow={d.used} aria-label="Tool calls used this month">
          <div style={{ width: `${pct}%` }} />
        </div>
        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>The count starts again on {d.resetsOn}.</div>
      </div>
      {higher.length > 0 ? (
        <div className="panel" style={{ fontSize: 12 }}>
          {higher.map((p) => (
            <div key={p.plan} className="row" style={{ justifyContent: "space-between", padding: "2px 0" }}>
              <span>
                <strong>{p.title}</strong>: {money(p.monthlyToolCalls)} calls a month, US${p.priceUsdMonth} a month
              </span>
              {d.canUpgrade ? (
                <button type="button" onClick={() => void upgrade(p)} disabled={asked !== null}>
                  Upgrade to {p.title}
                </button>
              ) : null}
            </div>
          ))}
          {!d.canUpgrade ? <div className="muted" style={{ marginTop: 4 }}>Upgrades are not available here: only a company admin can upgrade, and only once billing is set up.</div> : null}
          {asked ? <div className="muted" style={{ marginTop: 4 }}>Asked the assistant to start the {asked} upgrade. Payment happens on Stripe's page, outside the chat.</div> : null}
        </div>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MyPlanWidget />
  </StrictMode>,
);
