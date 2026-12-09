import { useState } from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";

/** A tool result, as the host hands it to the widget (standard MCP CallToolResult). */
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

/**
 * The one hook every Stockroom widget uses. It connects to the host with the
 * standard MCP Apps API (no Claude-only or ChatGPT-only calls), applies the
 * host's theme, colours and fonts, and keeps the latest tool result.
 *
 * The widget never fetches data on its own: it shows what the tool returned,
 * or calls a tool back through the host (app.callServerTool), which goes
 * through the same /mcp endpoint, the same token and the same company checks.
 */
export function useStockroomWidget<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  // The arguments the model called the tool with (for example list_orders'
  // filters), so a widget can call the same tool again for the next page.
  const [input, setInput] = useState<Record<string, unknown>>({});
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created: App) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (result: ToolResult) => {
        if (result.isError) {
          setToolError(firstText(result) ?? "The tool returned an error.");
          return;
        }
        setToolError(null);
        setData((result.structuredContent ?? null) as T | null);
      };
      created.ontoolcancelled = () => setToolError("The request was cancelled.");
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, isConnected, connectError: error, input, data, setData, toolError, setToolError };
}

/** The first text block of a tool result: our tools put a short summary there. */
export function firstText(result: ToolResult): string | undefined {
  const block = result.content?.find((c) => c.type === "text");
  return block && "text" in block ? block.text : undefined;
}

/** Amounts in the company's currency, with thousands separators. */
export function money(n: number): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
