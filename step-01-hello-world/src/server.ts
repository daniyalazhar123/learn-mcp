import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Called on every request. Build a new McpServer each time, so no tool state
// or request data is kept between callers.
export function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Returns a friendly greeting for the given name. Use it when the user asks to say hello to someone.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The name of the person to greet."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const message = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: { message },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, in UTC unless an IANA timezone such as Europe/London is given. Use it when the user asks what time it is.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("An IANA timezone name, for example Asia/Singapore. Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      let formatted: string;
      try {
        // Intl throws a RangeError for unknown timezone names. Return a clear
        // error the model can act on, instead of an opaque failure.
        formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a known IANA timezone. Try a name like UTC or Asia/Singapore.`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `${formatted} (${zone})` }],
        structuredContent: { timezone: zone, formatted },
      };
    },
  );

  return server;
}
