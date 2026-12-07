import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE widget (WIDGET=orders-table, sales-chart or order-form) into a
// single self-contained HTML file: React, the ext-apps SDK, our code and CSS
// are all inlined, because the host's sandbox blocks loading scripts from
// other sites. scripts/build-widgets.mjs runs this once per widget.
const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to the widget folder name.");

export default defineConfig({
  // fileURLToPath (not .pathname) so the paths also work on Windows.
  root: fileURLToPath(new URL(`./${widget}/`, import.meta.url)),
  plugins: [react(), viteSingleFile()],
  logLevel: "warn",
  build: {
    outDir: fileURLToPath(new URL(`../dist/widgets/${widget}/`, import.meta.url)),
    emptyOutDir: true,
  },
});
