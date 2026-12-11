import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./server";

// Created once when the Worker starts. It holds no request data: for every
// request it calls buildServer(mcp.notify) to make a fresh McpServer, so nothing
// from one caller can leak into another caller's answer, while mutations can
// notify any open subscriptions/listen streams on this handler.
export const mcp = createMcpHandler(() => buildServer(mcp.notify));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Only /mcp is served. Anything else gets a plain 404.
    if (url.pathname === "/mcp") {
      return mcp(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
