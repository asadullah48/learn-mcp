import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

/**
 * The four screens, served as ui:// resources (MCP Apps).
 *
 * A tool points at one of these URIs in its _meta.ui.resourceUri (see
 * server.ts). A chat app that supports MCP Apps shows the HTML in a sandboxed
 * frame and sends the tool's result into it; one without MCP Apps ignores the
 * pointer and shows the tool's text. The HTML holds no data: each widget only
 * shows what its tool returned for the signed-in company.
 */
export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom-inventory/stock-table.html",
    file: "stock-table",
    name: "Stock table",
    description: "Products with stock on hand, reorder level and status, with a low-stock filter and Load more.",
  },
  reorderForm: {
    uri: "ui://stockroom-inventory/reorder-form.html",
    file: "reorder-form",
    name: "Reorder form",
    description: "Low-stock products grouped by supplier, with editable quantities and a Create purchase order button.",
  },
  poCard: {
    uri: "ui://stockroom-inventory/po-card.html",
    file: "po-card",
    name: "Purchase order card",
    description: "One purchase order: supplier, lines, total, status and reminders.",
  },
  kpiDashboard: {
    uri: "ui://stockroom-inventory/kpi-dashboard.html",
    file: "kpi-dashboard",
    name: "Inventory dashboard",
    description: "Stock value, low and out-of-stock counts, purchase orders by stage, and what needs attention.",
  },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const w of Object.values(WIDGETS)) {
    registerAppResource(server, w.name, w.uri, { description: w.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [
        {
          uri: w.uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML[w.file],
          // Everything is inlined, so the widget needs no network access.
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }));
  }
}
