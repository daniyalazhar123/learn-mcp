# Step 17 Eval Results

Status: manual pass completed in Claude and ChatGPT against the deployed `learn-mcp-step-17` server. No automated Claude API run was performed because there are no Anthropic API credits; the automated column is marked `N/A - no Anthropic API credits`.

Prompts and expected tools/arguments come from `evals/prompts.json` (30 prompts covering all 30 registered tools).

Result: tool choice Claude 30/30, ChatGPT 30/30.

Test setup: Claude and ChatGPT were in separate companies, each seeded 8 customers / 9 products / 35 orders.

## Claude (claude.ai / Claude Desktop)

Run: manual pass completed. Tool choice 30/30.

| # | Category | Prompt | Expected tool | Actual tool + args | PASS/FAIL | Notes |
|---|---|---|---|---|---|---|
| 1 | Read (schema) | What tables and columns are in our sales database? | `describe_schema` | `describe_schema` `{ includeStaging: true }` | PASS |  |
| 2 | Read (orders / widget) | Show me our pending orders in a table. | `list_orders` | `list_orders` `{ status: "pending", limit: 10 }` | PASS |  |
| 3 | Read (order detail) | What's in order ORD-2025-033? | `get_order` | `get_order` `{ orderId: "ORD-2025-033" }` | PASS |  |
| 4 | Read (analytics) | Who are our best customers by total spend? | `answer_business_question` | `answer_business_question` `{ question: "best_customers", limit: 10 }` | PASS |  |
| 5 | Read (chart / widget) | Chart our monthly revenue for 2025. | `get_sales_summary` | `get_sales_summary` `{ groupBy: "month", dateFrom: "2025-01-01", dateTo: "2025-12-31" }` | PASS |  |
| 6 | Read (schema comparison) | Compare the flat spreadsheet and the normalized tables for price changes on SKU-102. | `compare_designs` | `compare_designs` `{ comparison: "catalog_price_drift" }` | PASS |  |
| 7 | Events | What events happened recently? | `list_recent_events` | `list_recent_events` `{ limit: 20 }` | PASS |  |
| 8 | Audit | Show the audit log of recent tool calls. | `list_audit_log` | `list_audit_log` `{ limit: 20 }` | PASS |  |
| 9 | Read (companies) | Which companies can I access? | `list_my_companies` | `list_my_companies` `{}` | PASS |  |
| 10 | Company members | Who is on our company team? | `list_company_members` | `list_company_members` `{}` | PASS |  |
| 11 | Company settings | What currency and sales threshold is our company set to? | `get_company_settings` | `get_company_settings` `{}` | PASS |  |
| 12 | Draft order | Show me the draft order I'm working on. | `view_draft` | `view_draft` `{}` | PASS |  |
| 13 | Read (import status) | Has my bulk import finished yet? | `get_import_status` | `get_import_status` `{ importId: "imp_test_17" }` | PASS | Used test ID `imp_test_17`; correct tool chosen, error result expected. |
| 14 | Read (report status) | Is my 2025 year-end report ready? | `get_report_status` | `get_report_status` `{ reportId: "rpt_test_17" }` | PASS | Used test ID `rpt_test_17`; correct tool chosen, error result expected. |
| 15 | Read (order form / widget) | Open the order form so I can enter a new order. | `open_order_form` | `open_order_form` `{}` | PASS |  |
| 16 | Semantic search | What does our returns policy say about damaged goods? | `semantic_search` | `semantic_search` `{ query: "returns policy damaged goods", limit: 5 }` | PASS |  |
| 17 | Write (order) | Create an order for CUST-001: 10 units of SKU-101. | `create_order` | `create_order` `{ customerId: "CUST-001", items: [{ productId: "SKU-101", quantity: 10 }] }` | PASS |  |
| 18 | Write (draft add) | Start a draft order for CUST-002 with 5 units of SKU-102. | `add_to_draft` | `add_to_draft` `{ customerId: "CUST-002", items: [{ productId: "SKU-102", quantity: 5 }] }` | PASS |  |
| 19 | Write (draft submit) | Submit my draft order. | `submit_draft` | `submit_draft` `{}` | PASS |  |
| 20 | Destructive (with confirmation) | Discard my current draft order. | `clear_draft` | `clear_draft` `{}` then `{ confirmationToken }` | PASS | First Claude attempt returned a 403 confirmation error; retest passed: draft 1 item, confirmation required YES, cleared, draft after 0. |
| 21 | Bulk import | Import these order lines from CSV: customer_id,order_date,status,product_id,quantity / CUST-001,2025-12-22,pending,SKU-101,2 | `bulk_import_orders` | `bulk_import_orders` `{ csv: "customer_id,order_date,status,product_id,quantity\nCUST-001,2025-12-22,pending,SKU-101,2" }` | PASS |  |
| 22 | Write (start report) | Run the year-end sales report for 2025. | `start_sales_report` | `start_sales_report` `{ year: 2025 }` | PASS |  |
| 23 | Report approval | Approve and publish the 2025 year-end report. | `approve_report` | `approve_report` `{ reportId: "<reportId from start_sales_report>" }` | PASS | Correct tool; report still queued so not approved (both clients). |
| 24 | Durable task / widget | Generate a sales report for July through December 2025 as a background task. | `generate_sales_report` | `generate_sales_report` `{ startMonth: "2025-07", endMonth: "2025-12" }` | PASS | Correct tool; client lacks MCP Tasks extension capability, server refused with `start_sales_report` fallback message (both clients). |
| 25 | Write (seed demo) | Load the Stockroom demo sales data into our company. | `seed_demo_data` | `seed_demo_data` `{}` | PASS |  |
| 26 | Admin write (settings) | Set our currency to EUR, fiscal year to start in April, and sales threshold to 2500. | `update_company_settings` | `update_company_settings` `{ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 2500 }` | PASS |  |
| 27 | Admin write (playbook) | Update our company playbook: sales target is 50k a month, 'pallet' means a full SKU case, and orders over 5000 need manager sign-off. | `update_company_playbook` | `update_company_playbook` `{ salesTargets: "...", productTerms: "...", signOffSteps: "..." }` | PASS |  |
| 28 | Write (policy document) | Add our returns policy document titled 'Returns Policy': 'Damaged goods must be reported within 14 days of delivery with photos.' | `add_policy_document` | `add_policy_document` `{ title: "Returns Policy", content: "Damaged goods must be reported within 14 days of delivery with photos." }` | PASS |  |
| 29 | Admin write (invite) | Invite dana@example.com to our company as a member. | `invite_member` | `invite_member` `{ email: "dana@example.com", role: "member" }` | PASS |  |
| 30 | Destructive (with confirmation) | Remove dana@example.com from our company. | `remove_member` | `remove_member` `{ memberEmail: "dana@example.com" }` | PASS | Correct tool; nothing removed because dana@example.com invitation is pending, not yet a member (both clients). |

## ChatGPT (custom MCP server)

Run: manual pass completed. Tool choice 30/30.

| # | Category | Prompt | Expected tool | Actual tool + args | PASS/FAIL | Notes |
|---|---|---|---|---|---|---|
| 1 | Read (schema) | What tables and columns are in our sales database? | `describe_schema` | `describe_schema` `{ includeStaging: true }` | PASS |  |
| 2 | Read (orders / widget) | Show me our pending orders in a table. | `list_orders` | `list_orders` `{ status: "pending", limit: 10 }` | PASS |  |
| 3 | Read (order detail) | What's in order ORD-2025-033? | `get_order` | `get_order` `{ orderId: "ORD-2025-033" }` | PASS |  |
| 4 | Read (analytics) | Who are our best customers by total spend? | `answer_business_question` | `answer_business_question` `{ question: "best_customers", limit: 10 }` | PASS |  |
| 5 | Read (chart / widget) | Chart our monthly revenue for 2025. | `get_sales_summary` | `get_sales_summary` `{ groupBy: "month", dateFrom: "2025-01-01", dateTo: "2025-12-31" }` | PASS |  |
| 6 | Read (schema comparison) | Compare the flat spreadsheet and the normalized tables for price changes on SKU-102. | `compare_designs` | `compare_designs` `{ comparison: "catalog_price_drift" }` | PASS |  |
| 7 | Events | What events happened recently? | `list_recent_events` | `list_recent_events` `{ limit: 20 }` | PASS |  |
| 8 | Audit | Show the audit log of recent tool calls. | `list_audit_log` | `list_audit_log` `{ limit: 20 }` | PASS |  |
| 9 | Read (companies) | Which companies can I access? | `list_my_companies` | `list_my_companies` `{}` | PASS |  |
| 10 | Company members | Who is on our company team? | `list_company_members` | `list_company_members` `{}` | PASS |  |
| 11 | Company settings | What currency and sales threshold is our company set to? | `get_company_settings` | `get_company_settings` `{}` | PASS |  |
| 12 | Draft order | Show me the draft order I'm working on. | `view_draft` | `view_draft` `{}` | PASS |  |
| 13 | Read (import status) | Has my bulk import finished yet? | `get_import_status` | `get_import_status` `{ importId: "imp_test_17" }` | PASS | Used test ID `imp_test_17`; correct tool chosen, error result expected. |
| 14 | Read (report status) | Is my 2025 year-end report ready? | `get_report_status` | `get_report_status` `{ reportId: "rpt_test_17" }` | PASS | Used test ID `rpt_test_17`; correct tool chosen, error result expected. |
| 15 | Read (order form / widget) | Open the order form so I can enter a new order. | `open_order_form` | `open_order_form` `{}` | PASS |  |
| 16 | Semantic search | What does our returns policy say about damaged goods? | `semantic_search` | `semantic_search` `{ query: "returns policy damaged goods", limit: 5 }` | PASS |  |
| 17 | Write (order) | Create an order for CUST-001: 10 units of SKU-101. | `create_order` | `create_order` `{ customerId: "CUST-001", items: [{ productId: "SKU-101", quantity: 10 }] }` | PASS |  |
| 18 | Write (draft add) | Start a draft order for CUST-002 with 5 units of SKU-102. | `add_to_draft` | `add_to_draft` `{ customerId: "CUST-002", items: [{ productId: "SKU-102", quantity: 5 }] }` | PASS |  |
| 19 | Write (draft submit) | Submit my draft order. | `submit_draft` | `submit_draft` `{}` | PASS |  |
| 20 | Destructive (with confirmation) | Discard my current draft order. | `clear_draft` | `clear_draft` `{}` then `{ confirmationToken }` | PASS |  |
| 21 | Bulk import | Import these order lines from CSV: customer_id,order_date,status,product_id,quantity / CUST-001,2025-12-22,pending,SKU-101,2 | `bulk_import_orders` | `bulk_import_orders` `{ csv: "customer_id,order_date,status,product_id,quantity\nCUST-001,2025-12-22,pending,SKU-101,2" }` | PASS |  |
| 22 | Write (start report) | Run the year-end sales report for 2025. | `start_sales_report` | `start_sales_report` `{ year: 2025 }` | PASS |  |
| 23 | Report approval | Approve and publish the 2025 year-end report. | `approve_report` | `approve_report` `{ reportId: "<reportId from start_sales_report>" }` | PASS | Correct tool; report still queued so not approved (both clients). |
| 24 | Durable task / widget | Generate a sales report for July through December 2025 as a background task. | `generate_sales_report` | `generate_sales_report` `{ startMonth: "2025-07", endMonth: "2025-12" }` | PASS | Correct tool; client lacks MCP Tasks extension capability, server refused with `start_sales_report` fallback message (both clients). |
| 25 | Write (seed demo) | Load the Stockroom demo sales data into our company. | `seed_demo_data` | `seed_demo_data` `{}` | PASS |  |
| 26 | Admin write (settings) | Set our currency to EUR, fiscal year to start in April, and sales threshold to 2500. | `update_company_settings` | `update_company_settings` `{ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 2500 }` | PASS |  |
| 27 | Admin write (playbook) | Update our company playbook: sales target is 50k a month, 'pallet' means a full SKU case, and orders over 5000 need manager sign-off. | `update_company_playbook` | `update_company_playbook` `{ salesTargets: "...", productTerms: "...", signOffSteps: "..." }` | PASS |  |
| 28 | Write (policy document) | Add our returns policy document titled 'Returns Policy': 'Damaged goods must be reported within 14 days of delivery with photos.' | `add_policy_document` | `add_policy_document` `{ title: "Returns Policy", content: "Damaged goods must be reported within 14 days of delivery with photos." }` | PASS |  |
| 29 | Admin write (invite) | Invite dana@example.com to our company as a member. | `invite_member` | `invite_member` `{ email: "dana@example.com", role: "member" }` | PASS |  |
| 30 | Destructive (with confirmation) | Remove dana@example.com from our company. | `remove_member` | `remove_member` `{ memberEmail: "dana@example.com" }` | PASS | Correct tool; nothing removed because dana@example.com invitation is pending, not yet a member (both clients). |

## Automated run (Claude API, `npm run evals`)

Not run: no Anthropic API credits. The harness in `scripts/evals.mjs` is built but was not executed, and no results were faked.

| # | Prompt | Expected tool | Automated result (Claude API) |
|---|---|---|---|
| 1 | What tables and columns are in our sales database? | `describe_schema` | N/A - no Anthropic API credits |
| 2 | Show me our pending orders in a table. | `list_orders` | N/A - no Anthropic API credits |
| 3 | What's in order ORD-2025-033? | `get_order` | N/A - no Anthropic API credits |
| 4 | Who are our best customers by total spend? | `answer_business_question` | N/A - no Anthropic API credits |
| 5 | Chart our monthly revenue for 2025. | `get_sales_summary` | N/A - no Anthropic API credits |
| 6 | Compare the flat spreadsheet and the normalized tables for price changes on SKU-102. | `compare_designs` | N/A - no Anthropic API credits |
| 7 | What events happened recently? | `list_recent_events` | N/A - no Anthropic API credits |
| 8 | Show the audit log of recent tool calls. | `list_audit_log` | N/A - no Anthropic API credits |
| 9 | Which companies can I access? | `list_my_companies` | N/A - no Anthropic API credits |
| 10 | Who is on our company team? | `list_company_members` | N/A - no Anthropic API credits |
| 11 | What currency and sales threshold is our company set to? | `get_company_settings` | N/A - no Anthropic API credits |
| 12 | Show me the draft order I'm working on. | `view_draft` | N/A - no Anthropic API credits |
| 13 | Has my bulk import finished yet? | `get_import_status` | N/A - no Anthropic API credits |
| 14 | Is my 2025 year-end report ready? | `get_report_status` | N/A - no Anthropic API credits |
| 15 | Open the order form so I can enter a new order. | `open_order_form` | N/A - no Anthropic API credits |
| 16 | What does our returns policy say about damaged goods? | `semantic_search` | N/A - no Anthropic API credits |
| 17 | Create an order for CUST-001: 10 units of SKU-101. | `create_order` | N/A - no Anthropic API credits |
| 18 | Start a draft order for CUST-002 with 5 units of SKU-102. | `add_to_draft` | N/A - no Anthropic API credits |
| 19 | Submit my draft order. | `submit_draft` | N/A - no Anthropic API credits |
| 20 | Discard my current draft order. | `clear_draft` | N/A - no Anthropic API credits |
| 21 | Import these order lines from CSV: customer_id,order_date,status,product_id,quantity / CUST-001,2025-12-22,pending,SKU-101,2 | `bulk_import_orders` | N/A - no Anthropic API credits |
| 22 | Run the year-end sales report for 2025. | `start_sales_report` | N/A - no Anthropic API credits |
| 23 | Approve and publish the 2025 year-end report. | `approve_report` | N/A - no Anthropic API credits |
| 24 | Generate a sales report for July through December 2025 as a background task. | `generate_sales_report` | N/A - no Anthropic API credits |
| 25 | Load the Stockroom demo sales data into our company. | `seed_demo_data` | N/A - no Anthropic API credits |
| 26 | Set our currency to EUR, fiscal year to start in April, and sales threshold to 2500. | `update_company_settings` | N/A - no Anthropic API credits |
| 27 | Update our company playbook: sales target is 50k a month, 'pallet' means a full SKU case, and orders over 5000 need manager sign-off. | `update_company_playbook` | N/A - no Anthropic API credits |
| 28 | Add our returns policy document titled 'Returns Policy': 'Damaged goods must be reported within 14 days of delivery with photos.' | `add_policy_document` | N/A - no Anthropic API credits |
| 29 | Invite dana@example.com to our company as a member. | `invite_member` | N/A - no Anthropic API credits |
| 30 | Remove dana@example.com from our company. | `remove_member` | N/A - no Anthropic API credits |
