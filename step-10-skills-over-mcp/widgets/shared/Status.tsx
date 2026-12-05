/** What a widget shows before it has data: connecting, an error, or waiting. */
export function Status(props: { connected: boolean; connectError: Error | null; toolError: string | null }) {
  if (props.connectError) return <p className="error">Could not connect to the chat app: {props.connectError.message}</p>;
  if (props.toolError) return <p className="error" role="alert">{props.toolError}</p>;
  if (!props.connected) return <p className="muted">Connecting…</p>;
  return <p className="muted">Waiting for data…</p>;
}
