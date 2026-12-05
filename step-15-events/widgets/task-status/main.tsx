import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { Status } from "../shared/Status";
import { firstText, money, useStockroomWidget } from "../shared/useStockroomWidget";

/** get_report_status's structuredContent (one run when called with a run_id). */
interface Run {
  run_id: string;
  from: string;
  months: number;
  status: string;
  current_step: string;
  refused_reason: string | null;
  engine_error: string | null;
  report: {
    orders: number;
    revenue: number;
    months: { month: string; revenue: number }[];
    top_products: { name: string; units: number; revenue: number }[];
    top_customers: { name: string; revenue: number }[];
    cut_short: boolean;
  } | null;
}
interface Runs {
  runs: Run[];
}

/** The stages a run goes through, in order, for the step list. */
const STAGES: { key: string; label: string }[] = [
  { key: "awaiting_confirmation", label: "Confirm a long period" },
  { key: "running", label: "Read the orders" },
  { key: "awaiting_approval", label: "Waiting for an admin to approve" },
  { key: "published", label: "Published" },
];
const STILL_WORKING = new Set(["running", "awaiting_confirmation"]);
const REFRESH_MS = 3000;
const MAX_REFRESHES = 40; // about two minutes, then the user presses Refresh

/**
 * TaskStatus: shows a report run's progress, refreshing itself (by calling
 * get_report_status through the host, with the user's own sign-in) while the
 * run is still working, then the finished report.
 */
function TaskStatus() {
  const w = useStockroomWidget<Runs>("stockroom-task-status");
  const [refreshes, setRefreshes] = useState(0);
  const [busy, setBusy] = useState(false);
  const run = w.data?.runs?.[0];

  async function refresh() {
    if (!w.app || !run) return;
    setBusy(true);
    try {
      const result = await w.app.callServerTool({ name: "get_report_status", arguments: { run_id: run.run_id } });
      if (result.isError) w.setToolError(firstText(result) ?? "Could not refresh.");
      else w.setData(result.structuredContent as unknown as Runs);
    } catch (err) {
      w.setToolError(err instanceof Error ? err.message : "Could not refresh.");
    } finally {
      setBusy(false);
      setRefreshes((n) => n + 1);
    }
  }

  // Poll while the run is working, a bounded number of times.
  useEffect(() => {
    if (!run || !STILL_WORKING.has(run.status) || refreshes >= MAX_REFRESHES) return;
    const t = setTimeout(refresh, REFRESH_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.status, run?.current_step, refreshes]);

  if (!run) return <div className="wrap"><Status connected={w.isConnected} connectError={w.connectError} toolError={w.toolError} /></div>;

  const at = STAGES.findIndex((s) => s.key === run.status);
  const failed = !STAGES.some((s) => s.key === run.status);
  const r = run.report;
  return (
    <div className="wrap">
      <h1>Sales report: {run.months} months from {run.from}</h1>
      <p className={failed ? "error" : "muted"} aria-live="polite">
        {run.status.replace(/_/g, " ")}: {run.current_step}
        {run.refused_reason ? `. ${run.refused_reason}` : ""}
        {run.engine_error ? `. ${run.engine_error}` : ""}
      </p>
      {!failed && (
        <>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={STAGES.length} aria-valuenow={at + 1}>
            <div style={{ width: `${((at + 1) / STAGES.length) * 100}%` }} />
          </div>
          <ol className="steps">
            {STAGES.map((s, i) => (
              <li key={s.key} className={i < at ? "done" : i === at ? "now" : "todo"}>{s.label}</li>
            ))}
          </ol>
        </>
      )}
      {r && (
        <>
          <p>
            <strong>{r.orders}</strong> orders, revenue <strong>{money(r.revenue)}</strong>
            {r.cut_short ? " (cut short: too many orders)" : ""}
          </p>
          <table>
            <caption className="muted">Top products</caption>
            <tbody>
              {r.top_products.map((p) => (
                <tr key={p.name}><th scope="row">{p.name}</th><td>{p.units} units</td><td>{money(p.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
          <table>
            <caption className="muted">Top customers</caption>
            <tbody>
              {r.top_customers.map((c) => (
                <tr key={c.name}><th scope="row">{c.name}</th><td>{money(c.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {w.toolError && <p className="error" role="alert">{w.toolError}</p>}
      <div className="row">
        <button onClick={refresh} disabled={busy}>{busy ? "Refreshing…" : "Refresh"}</button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
