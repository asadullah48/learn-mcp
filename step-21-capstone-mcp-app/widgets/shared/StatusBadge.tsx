/** A stock status as a coloured word (never colour alone, so it reads in any theme). */
export function StatusBadge(props: { status: "out" | "low" | "ok" | string }) {
  const label = props.status === "out" ? "Out" : props.status === "low" ? "Low" : props.status === "ok" ? "OK" : props.status.replace("_", " ");
  return <span className={`badge ${props.status}`}>{label}</span>;
}
