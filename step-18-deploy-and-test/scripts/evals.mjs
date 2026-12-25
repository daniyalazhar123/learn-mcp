// Step 18 automated eval harness (Claude API + MCP connector).
//
// Part 1 (choice-only): reads the staged server's tools/list definitions and asks
// the Claude API which tool and arguments it would choose for each prompt,
// without running any tool.
// Part 2 (read-only connector pass): sends read-only prompts with the staging
// server attached through the Claude API MCP connector (real tool calls, no
// write tools). Widgets are checked in the manual pass (evals/results.md).
//
// Requires ANTHROPIC_API_KEY and MCP_ACCESS_TOKEN in .dev.vars (or env).
// Optional: STAGING_MCP_URL, CLAUDE_MODEL.
// Never prints secrets. Does not overwrite the manual results tables.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDevVars } from "./migrate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");
const devVars = loadDevVars(stepDir);
const config = (key) => (process.env[key] || devVars[key] || "").trim();

const apiKey = config("ANTHROPIC_API_KEY");
const accessToken = config("MCP_ACCESS_TOKEN");
const mcpUrl = config("STAGING_MCP_URL") || "https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp";
const model = config("CLAUDE_MODEL") || "claude-sonnet-4-5";

if (!apiKey || !accessToken) {
  console.error(
    "Automated eval not run: set ANTHROPIC_API_KEY and MCP_ACCESS_TOKEN in .dev.vars. " +
      "No results were written and nothing was faked.",
  );
  process.exit(2);
}

const prompts = JSON.parse(
  fs.readFileSync(path.join(stepDir, "evals", "prompts.json"), "utf8"),
);

const READ_ONLY_TOOLS = new Set([
  "describe_schema",
  "list_orders",
  "get_order",
  "answer_business_question",
  "get_sales_summary",
  "compare_designs",
  "list_recent_events",
  "list_audit_log",
  "list_my_companies",
  "list_company_members",
  "get_company_settings",
  "view_draft",
  "get_import_status",
  "get_report_status",
  "open_order_form",
  "semantic_search",
]);

async function mcpRpc(method, params = {}) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP ${method} failed with HTTP ${res.status}`);
  }
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    return dataLine ? JSON.parse(dataLine) : {};
  }
  return text ? JSON.parse(text) : {};
}

async function anthropicMessages(body, extraHeaders = {}) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`Claude API error ${res.status}: ${json?.error?.message || "unknown error"}`);
  }
  return json;
}

function requiredArgs(prompt) {
  return Object.keys(prompt.key_args || {}).filter((key) => {
    const value = prompt.key_args[key];
    return typeof value !== "string" || !value.startsWith("<");
  });
}

async function runChoiceOnly(tools) {
  const results = [];
  for (const prompt of prompts) {
    const message = await anthropicMessages({
      model,
      max_tokens: 1024,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        input_schema: tool.inputSchema || { type: "object", properties: {} },
      })),
      tool_choice: { type: "any" },
      messages: [{ role: "user", content: prompt.prompt }],
    });
    const toolUse = (message.content || []).find((block) => block.type === "tool_use");
    const actualTool = toolUse?.name || null;
    const actualArgs = toolUse?.input || {};
    const toolMatches = actualTool === prompt.expected_tool;
    const argsPresent = requiredArgs(prompt).every((key) => key in actualArgs);
    results.push({
      id: prompt.id,
      prompt: prompt.prompt,
      expected_tool: prompt.expected_tool,
      actual_tool: actualTool,
      actual_args: actualArgs,
      pass: toolMatches && argsPresent,
    });
  }
  return results;
}

async function runReadOnlyConnector() {
  const readOnlyPrompts = prompts.filter((prompt) => READ_ONLY_TOOLS.has(prompt.expected_tool));
  const results = [];
  for (const prompt of readOnlyPrompts) {
    const message = await anthropicMessages(
      {
        model,
        max_tokens: 1024,
        mcp_servers: [
          {
            type: "url",
            url: mcpUrl,
            name: "stockroom",
            authorization_token: accessToken,
          },
        ],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
        messages: [{ role: "user", content: prompt.prompt }],
      },
      { "anthropic-beta": "mcp-client-2025-04-04" },
    );
    const toolUses = (message.content || [])
      .filter((block) => block.type === "mcp_tool_use")
      .map((block) => ({ name: block.name, input: block.input }));
    results.push({
      id: prompt.id,
      prompt: prompt.prompt,
      expected_tool: prompt.expected_tool,
      actual_tools: toolUses.map((use) => use.name),
      pass: toolUses.some((use) => use.name === prompt.expected_tool),
    });
  }
  return results;
}

const listed = await mcpRpc("tools/list");
const tools = listed?.result?.tools || [];
if (!Array.isArray(tools) || tools.length === 0) {
  throw new Error("tools/list returned no tools; check MCP_ACCESS_TOKEN and STAGING_MCP_URL");
}

const choiceOnly = await runChoiceOnly(tools);
const readOnlyConnector = await runReadOnlyConnector();
const outPath = path.join(stepDir, "evals", "results-automated.json");
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      runAt: new Date().toISOString(),
      model,
      mcpUrl,
      choiceOnly,
      readOnlyConnector,
    },
    null,
    2,
  ),
  "utf8",
);

const passedChoice = choiceOnly.filter((row) => row.pass).length;
const passedReadOnly = readOnlyConnector.filter((row) => row.pass).length;
console.log(
  `Wrote ${outPath}: choice-only ${passedChoice}/${choiceOnly.length} passed, ` +
    `read-only connector ${passedReadOnly}/${readOnlyConnector.length} passed.`,
);
process.exit(passedChoice === choiceOnly.length && passedReadOnly === readOnlyConnector.length ? 0 : 1);
