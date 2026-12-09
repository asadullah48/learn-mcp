import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

/**
 * Step 9: the three widgets, served as ui:// resources (MCP Apps).
 *
 * A tool points at one of these URIs in its _meta.ui.resourceUri (see
 * server.ts). A chat app that supports MCP Apps reads the resource once,
 * shows the HTML in a sandboxed frame, and sends the tool's result into it.
 * A chat app without MCP Apps ignores the pointer and shows the tool's text.
 *
 * The HTML is the same for every company and holds no data: each widget only
 * shows what its tool returned for the signed-in company.
 */
export const WIDGETS = {
  kpiCard: {
    uri: "ui://stockroom/kpi-card.html",
    file: "kpi-card",
    name: "Sales KPI scorecard",
    description: "Headline revenue, order count, AOV, active customers, target progress and top drivers.",
  },
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    file: "orders-table",
    name: "Orders table",
    description: "An interactive table of orders with a Load more button.",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    file: "sales-chart",
    name: "Sales chart",
    description: "A bar chart of sales totals by month, product or customer.",
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    file: "order-form",
    name: "Order form",
    description: "A form to choose a customer and products and create an order.",
  },
  // Step 14: progress of a report task, then the finished report.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    file: "task-status",
    name: "Report status",
    description: "The progress of a sales report task, then the finished report.",
  },
  // Step 20: the company's plan, usage this month and the upgrade choices.
  myPlan: {
    uri: "ui://stockroom/my-plan.html",
    file: "my-plan",
    name: "My plan",
    description: "The company's plan, its tool calls used this month, and the plans it can move to.",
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
          // Everything is inlined, so the widget needs no network access:
          // no connectDomains or resourceDomains in its content security policy.
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }));
  }
}
