export interface KpiItem {
  label: string;
  value: string;
  sub?: string;
}

/** Composable grid of headline KPI metric cards. */
export function KpiStrip(props: { items: KpiItem[] }) {
  return (
    <div className="kpi-grid">
      {props.items.map((item) => (
        <div className="kpi-tile" key={item.label}>
          <div className="kpi-label">{item.label}</div>
          <div className="kpi-value">{item.value}</div>
          {item.sub ? <div className="kpi-sub">{item.sub}</div> : null}
        </div>
      ))}
    </div>
  );
}
