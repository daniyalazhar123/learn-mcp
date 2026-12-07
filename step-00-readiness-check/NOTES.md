# Step 00 readiness notes

## Tool versions

| Tool | Version | Status |
| --- | --- | --- |
| Node.js | v22.23.2 | Below the 24.22.1 the step asks for. Kept on Node 22 for the hackathon, with Wrangler 4.170.0 working on it |
| npm | 10.9.8 | Passed |
| Git | 2.56.0.windows.4 | Passed |
| Wrangler | 4.170.0 | Passed (`npx wrangler --version`) |
| VS Code | Installed on Windows 11 | Passed (installed; version not re-checked) |
| Claude | Haiku 5.5 (claude-haiku-5-5) | Recorded for reference |

## Tool and account checks

| Check | Passed? | Proof |
| --- | --- | --- |
| Node | Not met, accepted for now | Node v22.23.2 is installed. The step asks for Node 24.22.1 or later, so this is a known gap. I will upgrade before the MCP Inspector step |
| npm, Git, Wrangler | Yes | Versions in the table above |
| VS Code | Yes | Installed on Windows 11 |
| Fork and clone | Yes | Fork at https://github.com/daniyalazhar123/learn-mcp, forked from panaversity/learn-mcp. The local clone's `origin` points to this fork |
| Cloudflare login | Yes | `wrangler whoami`: logged in with an OAuth token for smartydaniazhar234@gmail.com |
| Neon account | Yes | Account "Daniyal's projects", logged in, 17 projects visible |
| Stripe test mode | Yes | Sandbox account, dashboard shows Sandbox and Test mode. Business verification not done; staying in test mode |
| ChatGPT free account | Yes | Free plan, logged in as Daniyal Azhar |

## Reflection

- What I learned: I learned how to fork, clone, check tools, and connect Cloudflare with Wrangler.
- What was hard and how I got past it: Wrangler login kept opening in the wrong browser and timing out. I fixed it by copying the login link into the browser where Cloudflare was logged in.
- What I will learn next on my own: I will learn how to build a minimal MCP server with greet and get_time tools in Step 01.
