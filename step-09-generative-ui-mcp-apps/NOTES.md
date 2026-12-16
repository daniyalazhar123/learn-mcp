# Step 09 — Generative UI with MCP Apps — NOTES

## Live MCP URL
https://learn-mcp-step-09.smartydaniazhar234.workers.dev/mcp

## What I built
Remote MCP server `learn-mcp-step-09` serving three self-contained React MCP Apps widgets as `ui://` resources:
- `OrdersTable` for `list_orders`
- `SalesChart` for `get_sales_summary`
- `OrderForm` for `open_order_form` -> calls `create_order` from inside the widget

All widgets use standard `@modelcontextprotocol/ext-apps` APIs only.
No `window.openai`, no Claude-specific code, no ChatGPT-specific code.
`create_order` stays directly callable by the model too.

## Widget build
- `npm run build:widgets` — React 19 (production), strict TypeScript, `@modelcontextprotocol/ext-apps/react`
- Zero external CDN fetches, zero duplicate React copies — single shared vendor runtime in `src/widgets/generated.ts`
- `npm run deploy` runs `npm run build:widgets && wrangler deploy`

### Bundle sizes
- `ui://stockroom/orders-table.html`: 542.0 KB minified / 154.3 KB gzip
- `ui://stockroom/sales-chart.html`: 541.3 KB minified / 154.5 KB gzip
- `ui://stockroom/order-form.html`: 543.2 KB minified / 154.9 KB gzip
- `src/widgets/generated.ts`: 571.2 KB minified / 159.8 KB gzip
- Total Worker upload: 4,617.01 KiB uncompressed / 879.29 KiB gzip

### Payload budget
The 130 KB cap applies ONLY to `tools/call` tool-result payloads.
All three widget-linked tools (`list_orders`, `get_sales_summary`, `open_order_form`) return compact payloads well under 130 KB.
`ui://` bundles are host UI resources, not tool-result payloads.

## Tool-to-UI linkage
| Widget | `ui://` Resource | Linked Tool |
| --- | --- | --- |
| OrdersTable | `ui://stockroom/orders-table.html` | `list_orders` |
| SalesChart | `ui://stockroom/sales-chart.html` | `get_sales_summary` |
| OrderForm | `ui://stockroom/order-form.html` | `open_order_form` -> `create_order` |

Two-way messaging in all three widgets: `ontoolresult`, `ontoolinput`, `callServerTool`, `sendMessage`, `updateModelContext`.
Theming: `useHostStyles` + `useDocumentTheme`, `autoResize: true`, `safeAreaInsets`, semantic tables / SVG `role="img"`, keyboard focus states.

## Multi-tenancy
- Every widget bundle is static UI code with zero embedded company data and empty strict `csp: {}`.
- Every tool call and every widget-initiated `app.callServerTool(...)` call passes through `/mcp` OAuth verification, live D1 `resolveTenantContext(...)`, and `forTenant(ctx, ...)` with forced Postgres RLS.
- No tool or widget input accepts `org_id` or `user_id`.

## Infrastructure — Step 09 (own resources, no Step 08 IDs reused)
- **Worker:** `learn-mcp-step-09` — Version ID `680d3002-41ae-4fb9-b3b5-cf426734a1a8`
- **D1 (`AUTH_DB`):** `learn-mcp-step-09-auth` — `3264efaa-6674-41da-864d-0f6ecf4d2fdc`
- **KV (`SETTINGS_KV`):** `learn-mcp-step-09-SETTINGS_KV` — `1c5b04a30bc4432b985136550f76a873`
- **Hyperdrive (`HYPERDRIVE_SHARED`):** `4ae9b13f768f441d827358d6ca8f674e` — Neon branch `step-09-shared`, `caching.disabled: true`
- **Hyperdrive (`HYPERDRIVE_ENTERPRISE`):** `a91f534bfd9d41d3b05d9307e82910b0` — Neon branch `step-09-enterprise`, `caching.disabled: true`

## Seed — Personal's Company (main account)
Seed SQL run on BOTH `step-09-shared` and `step-09-enterprise`:
- Statement executed successfully, 9 queries each
- OrgId: `e2638d15-90d3-4737-9c59-c10943585480`
- 3 seeded orders:
    - `ORD-2025-001` — Northwind Grocers, Portland — completed — 15 units — $425.00
    - `ORD-2025-002` — Harbor Hardware, Seattle — shipped — 14 units — $340.00
    - `ORD-2025-003` — Summit Office Co, Denver — pending — 12 units — $252.00
- Total: 41 units — $1,017.00

## Verification

### Automated
- `npm run typecheck` — PASS
- `npm test` — PASS (`2 passed (2)`, `27 passed | 1 skipped (28)`)

### Live — Claude (main account, auth `smartydaniazhar234@gmail.com`)
- Prompt: `Yes, pull from Smartydaniazhar234 MCP — use list_orders and show OrdersTable.`
- Result: OrdersTable widget opened, showed all 3 orders, newest first
- Screenshot: `claude.png`

### Live — ChatGPT (main account, auth `smartydaniazhar234@gmail.com`)
- Prompt: `Show me our recent orders in a table.`
- Result: OrdersTable widget opened with the same 3 orders, plus text table below showing the same 3 orders
- Summary shown: 3 orders, 41 units, $1,017 total
- Screenshot: `chatgpt.png`

### OrderForm check
- `open_order_form` loaded company customers and products in the form (not empty after seed).
- `create_order` remains directly callable by the model.

## What was hard
At first the OrdersTable was empty because the seed had not run yet for the main company. I ran the seed SQL on both Neon branches, then re-asked in a new chat — after that Claude and ChatGPT both showed the same 3 orders with matching totals.

## Reflection
- **What I learned:** How a remote MCP server serves React widgets as `ui://` resources, and how the widget calls back into the same server with `callServerTool` — the UI is just static code, all data still comes through the tool with tenant checks.
- **What was hard and how I got past it:** Empty orders table at first. Fixed by running the seed SQL on both `step-09-shared` and `step-09-enterprise`, then re-testing in a new chat.
- **What I will learn next on my own:** How skills change tool discovery in Step 10, and how the same widget pattern works when tools are loaded per-company.

## Submission
- `claude.png` and `chatgpt.png` in `step-09-generative-ui-mcp-apps/`
- `.dev.vars` NOT committed
- Tag: `step-09-done`