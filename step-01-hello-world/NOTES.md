https://learn-mcp-step-01.smartydaniazhar234.workers.dev/mcp

# Step 01 — Hello World: Notes

A minimal remote MCP server on Cloudflare Workers, serving `/mcp` with Cloudflare's stateless `createMcpHandler` and MCP SDK v2. It exposes two tools: `greet` and `get_time`.

## Run, test and deploy

Run these from inside `step-01-hello-world/`:

```bash
npm install
npm run dev
npm test
npm run deploy
```

The Worker is named `learn-mcp-step-01` and deploys to the account's `workers.dev` subdomain as `https://learn-mcp-step-01.smartydaniazhar234.workers.dev`. Only `/mcp` is served; other paths return 404.

## Manual test results (honest record)

- **Inspector, `greet` — PASS.** Called with `daniyal`; returned `Hello, daniyal! Welcome to Stockroom's MCP server.`
- **Inspector, `get_time` — PASS.** Run #3 and Run #4 both returned the current time correctly.
- **Deploy — PASS.** `npm run deploy` uploaded successfully, and a live `tools/list` request to the `/mcp` URL returned HTTP 200 with both tools listed.
- **Claude — PASS.** Connected as a custom connector and the model called `greet`.
- **ChatGPT — PASS with a strict prompt.** On the first test, the model called `greet` but added an extra line of its own ("Hope you're having a great day"). On the second test with the strict prompt "Return tool output exactly, no extra sentences," the reply was exactly the tool output.

The ChatGPT difference was the model adding chatter, not the server returning anything extra: the tool response itself was identical in both tests.

## Screenshots
Saved in images/ inside this step folder:
![Claude calling greet](images/claude.png)
![ChatGPT calling greet with strict prompt](images/chatgpt.png)

## Reflection

What I learned: a remote MCP server is just a normal HTTPS service, and once it is deployed every client connects to the same `/mcp` URL with no local install.

What was hard and how I got past it: registering the `workers.dev` subdomain blocked the first deploy, and ChatGPT added extra text; fixed by checking screenshots with guidance and using the strict prompt.

What I will learn next on my own: how tool names, descriptions and input schemas change which tool the model picks, and how to test that deliberately.
