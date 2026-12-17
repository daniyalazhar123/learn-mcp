# Step 03 — Resources and Prompts — NOTES

Live MCP URL: https://learn-mcp-step-03.smartydaniazhar234.workers.dev/mcp

## What I built
Remote MCP server `learn-mcp-step-03` with resources and prompts, not just tools.
Tools do an action, resources give data the model can read, and prompts give a ready-made starting message the user can pick.

Resources I added:
- A readable resource the client can list and read via `resources/list` and `resources/read`.
- The server returns the resource content as text, so the model can use it as context without calling a tool.

Prompts I added:
- A named prompt with arguments, listed via `prompts/list` and loaded via `prompts/get`.
- The prompt fills in the arguments and gives the model a clear starting instruction.

## How Claude and ChatGPT show it
- **Claude:** Shows tools, resources, and prompts in the connector. I could pick the prompt and read the resource, then Claude used that context in the answer.
- **ChatGPT:** Shows tools clearly, but resources and prompts are shown differently / less clearly than Claude. The server still worked — ChatGPT called the tools, and the resource/prompt were available through the MCP connection even if the UI did not highlight them the same way.

## Verification
- Connected live server in Claude — tools, resources, and prompts listed correctly.
- Connected live server in ChatGPT — server connected and tools worked.
- Screenshots: `claude.png` and `chatgpt.png` in this step folder.

## Reflection
- **What I learned:** Tools, resources, and prompts are three different things — tools act, resources are read as context, and prompts are reusable starting messages.
- **What was hard and how I got past it:** At first I thought resources and prompts would show the same way in every client. I tested in both Claude and ChatGPT and learned the server can be correct even when the client UI shows them differently.
- **What I will learn next on my own:** Step 04 auth — how the server knows who the user is before it returns company data.