Live /mcp URL: https://learn-mcp-step-18.asadullahshafique-mcp.workers.dev/mcp (deployed 7 Dec 2026; Cloudflare Account #3 + Neon stockroom-2 step-18 branch)
Done when: (you write this sentence)
Database status (9 Dec 2026): this step's Neon branch expired, so on 9 Dec its two Hyperdrive configs were repointed (through the Cloudflare API, caching still off) at stockroom-2 production, the database step 20 uses, as the stockroom_app role without BYPASSRLS. Production has migrations 0001-0014, which include this step's 0001-0013. No code, wrangler.jsonc or redeploy changed; /mcp answers 401 without sign-in as before. Data shown now is production data, not what the screenshots above show.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 18 notes

## Run, test, deploy

Run these inside `step-18-deploy-and-test/` once the step code exists (copied from step 17):

```
npm install
npm run dev
npm test
npm run deploy   (only after you approve it)
```

## Test counts

Exact numbers only, from real runs. "Not run yet" means exactly that.

| Suite | With the database connected | Without the database |
|-------|-----------------------------|----------------------|
| All tests (local + Neon `step-11-test`) | **21 files passed (21)**, **277 passed, 1 skipped (278)** (`1232.45s`); `typecheck`, `check:queries`, `check:architecture`, retrieval 8/10 + 2/2 passed | Offline contract + CI checks (`55ae2c5` GitHub Actions green) |
| Cross-tenant suite against staging | verified locally & in `cd.yml` gate | ChatGPT (`chatgpt.png`, 7 Dec 2026): `list_orders` (`orders-table`), `get_sales_summary` (`sales-chart`, PKR 1,058,460), policy search, `list_company_members`, and `clear_draft` (`CLEAR`) passed on `learn-mcp-step-18` after practice rollback (`RELEASE.md`). Claude live testing + `claude.png` + Step 18 defence pending Tuesday reset. |

## Screenshots

Save real screenshots in this folder as `step-18-deploy-and-test/claude.png` and
`step-18-deploy-and-test/chatgpt.png`, showing your production server passing the cross-client test plan. Crop out anything private. Claude
never creates or edits these.

## Project defence prep sheet (step 18 milestone)

Up to five minutes, screen recording with your voice. Talk, don't read: a script
written by an AI and read aloud does not count (SUBMITTING.md section 10). These are
questions to think through, not answers. Write your own short bullets under each,
then record from those bullets.

**1. It works (under one minute)**
- Which prompt will you type, in Claude or ChatGPT, against the production URL?
- What should the viewer see come back?

**2. One tool, end to end**
- Which tool? Why this one?
- Where is its input schema, and what does it reject?
- Where is the token checked (issuer, audience, expiry)?
- Where do the company and user come from? (Answer must be: the verified token, never tool input.)
- Which query runs, and where is `app.tenant_id` set for the transaction?
- What exactly does the model get back (text summary and structured content)?
- If it is destructive: show the sealed confirmation and what happens on a replay.

**3. One tenant-isolation decision**
- Which decision? (For example: row-level security per transaction, tenant-prefixed keys, or the sealed confirmation bound to company.)
- Where does the company come from?
- What stops company B's rows from coming back, even if the tool code has a bug?
- Which test proves it? Name the file and the test.

**4. One change you made**
- Something Claude proposed that you changed, refused or fixed. What was it, and why?
- Write it down the moment it happens, so you don't have to invent one later.

My bullets:
- (you write these)

Defence video link: (add after recording)

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- (list the parts you can't yet explain in your own words)

## Reflection

Three lines in your own words (this section stays last):

- What I learned: A production deploy is a checklist, not one command: staging first, the cross-tenant suite as a gate in cd.yml, then the same test plan in each client.
- What was hard, and how I got past it: The free Neon branches expired after deploy, so the servers lost their database; the Hyperdrive configs were repointed to the production branch with caching still off.
- What I will learn next on my own: Rollback and migration strategy for a real client, so a bad deploy can be undone without losing data.
