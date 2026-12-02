import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

/**
 * Builds a brand-new MCP server with our tools registered.
 *
 * The handler in index.ts calls this once for EVERY request. Nothing here
 * may be stored at module level, because Cloudflare can run many copies of
 * this Worker and any copy may answer the next request (book lesson 17.4).
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person. Use this when the user asks you to say hello to, welcome or greet someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person's name, for example 'Ali'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Use this when the user asks what time or date it is, optionally in a specific place. Pass an IANA time zone such as 'Asia/Karachi' or 'Europe/London'; leave it out for UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("IANA time zone name, for example 'Asia/Karachi'. Defaults to 'UTC'."),
      }),
      outputSchema: z.object({ timezone: z.string(), iso: z.string(), local: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can retry with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${tz}". Use an IANA name such as "Asia/Karachi", "Asia/Dubai" or "UTC".`,
            },
          ],
        };
      }
      const result = { timezone: tz, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${tz}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
