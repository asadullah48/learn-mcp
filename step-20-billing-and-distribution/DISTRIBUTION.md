# DISTRIBUTION.md: listing Stockroom sales (learn-mcp step 20)

A draft of what a directory review needs. Nothing here has been submitted. I
wrote this from the step README and from how this server works; I have **not**
re-read Claude's submission and review-criteria pages or OpenAI's plugin
guidelines line by line for this draft, so check every item against them
before a real submission:

- Claude: <https://claude.com/docs/connectors/building/submission> and <https://claude.com/docs/connectors/building/review-criteria>
- ChatGPT: <https://developers.openai.com/plugins/deploy/submission> and <https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization>

## 1. Public listing or custom connector?

| Situation | Choice |
|---|---|
| One client company (a private Stockroom deployment) | Custom connector: share the `/mcp` URL with that client. No review, no listing. |
| Stockroom sold to many small distributors | Public listing in both directories, with the checklist below. |

## 2. Server facts a reviewer asks for

| Item | Value |
|---|---|
| Name | Stockroom sales |
| MCP URL | `https://learn-mcp-step-20.<your-subdomain>.workers.dev/mcp` (not deployed yet) |
| Transport | Streamable HTTP, MCP 2026-07-28, stateless |
| Auth | OAuth 2.1 (Better Auth), PKCE, scopes `sales:read` and `sales:write` |
| Tools | 32. Each has a title, a description written for the model, and correct `readOnlyHint` / `destructiveHint` annotations (checked by `test/sales-tools.test.ts`) |
| Widgets | 6 MCP Apps widgets (`ui://stockroom/...`), each one self-contained HTML, under 600 KB, no outside scripts |
| Destructive tools | `remove_member` and `clear_draft`. Both ask for a typed confirmation first (elicitation, or a two-call fallback) |
| Money | `upgrade_plan` opens Stripe Checkout through URL-mode elicitation (or returns a plain link after a typed confirmation). No card data ever passes through the chat or this server |
| Tenancy | Each company's data is separate (row-level security in Neon, per-company Durable Objects and KV keys). No tool takes a company or user id |

## 3. Directory checklist

Tick each box only after checking it on the deployed server.

**Both directories**
- [ ] Deployed over HTTPS, `/mcp` answers 401 with `WWW-Authenticate` before sign-in, and OAuth discovery works (`/.well-known/oauth-protected-resource`)
- [ ] Sign-in works from a fresh browser for a new user and for the reviewer test account (section 6)
- [ ] Every tool works in Claude and in ChatGPT with the reviewer account, and returns a useful text answer when a client shows no widget
- [ ] Error messages are short and say what to do next (no stack traces, no SQL)
- [ ] Destructive and paid actions ask first
- [ ] Privacy policy and terms are online at public URLs (drafts in sections 4 and 5)
- [ ] A support contact (an email address the reviewer can write to)
- [ ] Screenshots (section 7)
- [ ] No secrets in the repo; Stripe in test mode for the review, live mode only after approval

**Claude Connectors Directory**
- [ ] Tool names and descriptions are clear and do not overlap (`npm run evals` checks the model picks the right tool)
- [ ] Widgets follow the host theme (light and dark checked by hand)
- [ ] Upgrade flow: URL-mode elicitation opens Stripe Checkout outside the chat

**ChatGPT plugin directory**
- [ ] Deploy the listed server with `DISTRIBUTION_CHANNEL = "chatgpt_directory"` in `wrangler.jsonc` vars. Then:
  - `upgrade_plan` refuses and tells the user to manage the plan on the Stockroom website (no checkout link in the chat)
  - `get_my_plan` still shows the plan and usage, with `canUpgrade: false`, so the widget shows no Upgrade button
  - the monthly limits still apply on every tool call
- [ ] Check section 5.1 of OpenAI's guidelines again: whether showing the plan name and usage at all is allowed. If not, hide the other plans' prices in `get_my_plan` too (not done yet)

## 4. Privacy policy (draft)

> **Stockroom sales: privacy policy (draft)**
>
> **What we store.** Your account (name, email, a hashed password), the company you belong to and your role, and the sales data your company puts into Stockroom (customers, products, orders, policies, playbooks). For billing: your company's plan, its tool-call count for the month, and a Stripe customer id. We never see or store card numbers: payment happens on Stripe's page.
>
> **What we do not store.** The text of your chats. The assistant (Claude or ChatGPT) sends us only the tool calls it makes.
>
> **Who can see it.** Only signed-in members of your company. Each company's data is kept apart, and our own logs record who called which tool and when, never the tool's inputs or results.
>
> **Where.** Cloudflare (the server, sign-in data, counters) and Neon (the sales database), and Stripe for payments.
>
> **Keeping and deleting.** Data is kept while your company has an account. An admin can ask us to delete the company's data; we delete it within 30 days.
>
> **Contact.** (support email)

## 5. Terms of service (draft)

> **Stockroom sales: terms (draft)**
>
> 1. Stockroom gives your company tools to read and manage its sales data through an AI assistant. Check important numbers before acting on them: the assistant can make mistakes.
> 2. Plans: Free (1,000 tool calls a month), Pro (20,000, US$29 a month) and Team (100,000, US$99 a month). The count starts again on the first day of each month (UTC). Over the limit, tool calls are refused until the next month or an upgrade.
> 3. Paid plans renew monthly through Stripe until cancelled. Cancelling moves the company back to Free.
> 4. Your company owns its data. You may not use Stockroom to break the law or to reach another company's data.
> 5. The service is provided as is during this bootcamp; it is not a production service.

## 6. Reviewer test account

- A separate test company, created only for the review, seeded with the sample data (`npm run seed:mine` after signing in as the reviewer account).
- Role: admin, so the reviewer can try every tool, including `upgrade_plan`.
- A second, member-only account in the same company, to show that admin tools answer 403.
- Stripe in **test mode**, so the reviewer can pay with Stripe's test card and see the plan change.
- The password goes in the submission form only, never in this file or the repo.

## 7. Screenshots each directory needs

Real screenshots, cropped of anything private (I take them myself; Claude never makes them):

1. The sales chart widget answering "Chart my sales by month."
2. The KPI card (`get_sales_kpis`).
3. `get_my_plan` with its widget, showing usage.
4. A "Monthly limit reached" answer.
5. The Stripe Checkout page opened from `upgrade_plan` (test mode), then `get_my_plan` on the new plan. (Claude only: not for the ChatGPT listing.)
6. A confirmation prompt before `remove_member`.

## 8. What is still missing before a real submission

- The server is not deployed yet (no D1, KV or Hyperdrive ids, no secrets set).
- No Stripe test account: no `STRIPE_SECRET_KEY`, price ids or webhook endpoint yet. Billing answers "not configured" until then.
- Privacy policy and terms are drafts: they need a real support email, public URLs and a careful read.
- Screenshots in section 7 are not taken.
- The checklist in section 3 is not ticked: none of it has been checked on a deployed server.
- I have not compared this file with the directories' current review criteria (see the top of this file).
