import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

/**
 * A DELIBERATELY BAD tool, kept only for the comparison in NOTES.md.
 * It is never registered on the live server (index.ts does not import it).
 *
 * What is wrong with it:
 * - The name "notes" says nothing about what it does.
 * - There is no description, so the model must guess when to call it.
 * - One tool does four jobs through a free-text "action" string.
 * - The schema accepts any string of any length for every field.
 * - No annotations, so a host cannot tell that it may delete data.
 * - It returns raw JSON text only, and throws on errors.
 */
export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        data: z.string().optional(),
      }),
    },
    async ({ action, data }) => {
      throw new Error(`not implemented: ${action} ${data ?? ""}`);
    },
  );
}
