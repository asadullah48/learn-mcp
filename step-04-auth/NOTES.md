Live MCP URL: https://learn-mcp-step-04.asadullah-mcp.workers.dev/mcp
Done when: Claude and ChatGPT complete OAuth sign-in, notes remain scoped to the signed-in user and company, and the tenant-isolation and role checks pass.
Project defence video: https://youtu.be/a2q8bSam4pk

# Step 04 notes: Auth with Better Auth, companies and roles

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | Entry point. Only loads `worker.ts` with `import()` (a bundling fix, see "Known issues"). |
| `src/worker.ts` | Routes: OAuth discovery (`/.well-known/...`), Better Auth (`/api/auth/*`), the three pages, and the protected `/mcp`. Creates the MCP handler once. |
| `src/auth.ts` | Better Auth config: D1 database, email + password, organization plugin (companies, `admin`/`member`), JWT plugin, OAuth provider. Creates a personal company on first sign-up. |
| `src/identity.ts` | `authenticate()`: checks the bearer token (signature, issuer, audience), reads `sub` and `org_id`, then looks up the **current** role in D1 on every request. Returns 401 or 403 when it must. |
| `src/tenant.ts` | `notesPrefix()`: builds `org:<orgId>:user:<userId>:note:` from the verified identity only. |
| `src/server.ts` | The notes tools, resources and prompt from step 3, now scoped to the caller, plus the admin-only `list_company_members`. |
| `src/notes-store.ts` | KV access; every function takes the caller's prefix. |
| `src/pages.ts` | `/sign-in`, `/select-company`, `/consent`: plain HTML pages shown while connecting. |
| `migrations/0001_better_auth.sql` | The D1 schema for auth (16 tables), generated from this exact config with Better Auth's `getMigrations()`. |
| `test/oauth-helper.ts` | Runs the real OAuth flow in tests: sign up, register client, authorize with PKCE, consent, token. |
| `test/auth.test.ts`, `test/tenant-isolation.test.ts` | Auth and cross-tenant tests (see below). |

## How a tool gets the user, company and role

1. A request reaches `/mcp` with `Authorization: Bearer <token>`.
2. `authenticate()` (in `src/identity.ts`) verifies the JWT against our own public keys, checks `issuer = <url>/api/auth` and `audience = <url>/mcp`.
3. `userId = token.sub`, `orgId = token.org_id`. `org_id` was written into the token when the user approved the connection: it is the company that was active in their session then.
4. Role: `SELECT role FROM member WHERE userId = ? AND organizationId = ?`, run on **every** request. No row means 403.
5. `worker.ts` passes `{ userId, orgId, role }` to the MCP handler as `authInfo.extra.identity`; the factory gives it to `createServer({ identity })`. No tool takes a user or company id as input.

## Set up (one time, needs Wrangler login)

```powershell
npx wrangler whoami
npx wrangler kv namespace create NOTES                 # paste the id into wrangler.jsonc
# D1: already created and set in wrangler.jsonc (id b14cec53-..., shared with step 05)
copy .dev.vars.example .dev.vars                       # then copy BETTER_AUTH_SECRET from ..\step-05-relational-databases\.dev.vars
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
```

## Run, test and deploy (inside `step-04-auth`)

```powershell
npm install
npm run typecheck     # wrangler types --strict-vars=false && tsc
npm test
npm run dev           # http://localhost:8787 ; open /sign-in to try the page
```

Deploy (publishes a public URL):

1. In `wrangler.jsonc`, set `BETTER_AUTH_URL` to your Worker's address, for example `https://learn-mcp-step-04.<subdomain>.workers.dev` (no trailing slash). Tokens are only valid for this exact address.
2. Push step 5's `BETTER_AUTH_SECRET`, not a new one. Steps 4, 5 and 6 share one auth database, and its signing key is locked with that secret; a different value makes the token endpoint fail with "Failed to decrypt private key". In PowerShell: `(Get-Content ..\step-05-relational-databases\.dev.vars | Select-String '^BETTER_AUTH_SECRET=').Line.Split('=',2)[1] | .\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET`
3. **Skip** `wrangler d1 migrations apply ... --remote` here. The remote D1 is shared with step 05, and step 05 applies the auth tables. Running step 4's migration too would try to create the same tables twice. (`--local` is still fine for `npm run dev`.)
4. `npm run deploy`

Connect: add `https://learn-mcp-step-04.asadullah-mcp.workers.dev/mcp` as a custom connector in claude.ai / Claude Desktop, and as a custom MCP server in ChatGPT. The client opens our `/sign-in` page: choose **Create account** the first time, then **Allow** on the consent page.

## Test results

| Where | Command | Result |
| --- | --- | --- |
| Claude's Linux sandbox, 2026-12-01 | `npm test` | **34 passed, 0 failed** (5 test files) |
| Claude's Linux sandbox, 2026-12-01 | `npm run typecheck` | passed, 0 errors |
| Your Windows PC | `npm test` | _not run yet: fill in your own numbers_ |

Per file: `tools` 8, `stateless` 1, `resources-prompts` 8, `auth` 10, `tenant-isolation` 7.

**With and without a database:** all 34 tests use a **local** D1 and KV that the test runner creates (Miniflare), with `migrations/0001_better_auth.sql` applied first. None need your real Cloudflare D1. So the count is 34 with the local database and there is no separate "no database" run: without D1 nothing can sign in.

Also checked by hand in the sandbox (not part of `npm test`):

- `npm run dev` with the real Wrangler bundle: `/sign-in` returns 200, `/mcp` without a token returns 401 with the `WWW-Authenticate: Bearer resource_metadata=...` header, both discovery documents load.
- A script ran the full flow against `npm run dev`: sign up, register client, authorize, consent, token (a JWT), then `create_note` and `list_company_members` both answered 200.
- A headless Chromium browser opened the authorize URL, was sent to `/sign-in`, created an account, saw the consent page with the client's name, clicked **Allow**, and was sent back to the client with a `code`.
- **Not checked:** the `/select-company` page in a browser (it only appears if a session has no active company), and any connection from the real Claude or ChatGPT apps.

## Tenant isolation: what the tests prove

| Test | Proves |
| --- | --- |
| one user cannot read, list or delete another user's note | `get_note`, `list_notes`, `resources/read` and `delete_note` all fail for user B on user A's note id |
| stores notes under `org:<orgId>:user:<userId>:note:<noteId>` | the KV key really has this shape |
| the same user sees different notes in different companies | the company in the token changes what you see |
| an admin can list company members | role check passes for admins |
| a member gets a 403-style error from the admin-only tool | role check blocks members |
| removing a member blocks their very next request | membership is re-read per request (403) |
| demoting an admin removes admin rights on the next request | role is re-read per request |

## Client registration: CIMD and DCR

- **Dynamic Client Registration (DCR)** is on: a client posts its details to `/api/auth/oauth2/register` and gets a `client_id`. Only https (or loopback) redirect URIs are accepted, and PKCE is required.
- **Client ID Metadata Documents (CIMD)**, which the 2026-07-28 spec prefers, need Better Auth's separate `@better-auth/cimd` plugin (version 1.7.29 exists on npm). **It is not added here yet.** Adding it is a good improvement round.
- Which one Claude and ChatGPT use today: I could not check this from the sandbox. After you connect each app, look in D1: `npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT clientId, name, clientDiscoveryId FROM oauthClient"`. A DCR client has a random `clientId`; a CIMD client's id is a URL. Write what you saw here.

## Security review (prompt 8)

| Area | Status |
| --- | --- |
| Token validation | Signature checked with our own JWKS, plus `issuer` and `audience`. A forged token, a non-JWT, and a session token are all rejected (tests). |
| Membership and role | Re-read from D1 on every request; removal and demotion take effect at once (tests). |
| Redirect URIs | Must be registered; plain `http` is refused except for loopback. PKCE (S256) is required. |
| Open client registration | Anyone may register a client, as MCP needs. The user still has to sign in and press **Allow**, and the consent page shows the client's self-chosen name, so a user must not trust the name alone. |
| Secrets | `BETTER_AUTH_SECRET` only in `.dev.vars` (git-ignored) and `wrangler secret`. `.dev.vars.example` holds a placeholder. |
| CORS | The MCP handler's default CORS. Tokens travel in a header, not cookies, so a hostile site cannot call `/mcp` as the user. Auth pages send `frame-ancestors 'none'` (no clickjacking). |
| Rate limits | Better Auth's limits are on, stored in D1 (not memory). Tests turn them off with `AUTH_RATE_LIMIT=off`. |
| Notifications | `resources/list_changed` is a broadcast on one Worker copy. It carries no data, but a listener in another company can see *that* something changed. Fine for now; scope it per company before real customers. |

## Known issues found while building

- **Bundling fix:** with Better Auth's OAuth plugin, `wrangler dev` failed at startup with `ZodLazy is not a constructor` (tests still passed, because they bundle differently). `src/index.ts` now loads the app with `import()`, which fixed it. Keep this in mind if you upgrade packages.
- **Hang fix:** if a request created Better Auth but never used it, a later request could hang. `getAuth()` now waits for setup inside the same request (`await auth.$context`).
- **Sign-up order:** Better Auth creates the first session before the "create personal company" hook runs, so the hook also sets that session's active company.

## Screenshots (you take these)

- `step-04-auth/claude.png`: signing in and using your own notes in Claude
- `step-04-auth/chatgpt.png`: the same in ChatGPT

---

## Project defence prep (SUBMITTING.md section 10)

These are **talking points to study, not a script.** SUBMITTING.md says a script written by an AI and read aloud does not count. Read the code, then explain it in your own words. Up to 5 minutes.

**1. It works (under 1 minute).** Show Claude (or ChatGPT) connected to your step 4 URL. Ask it to save a note, then list your notes.

**2. One tool end to end: `create_note`.** Open these files at your `step-04-done` tag and follow the call:

- `src/worker.ts`: the request hits `/mcp`, so `authenticate()` runs first.
- `src/identity.ts`: token checked (signature, issuer, audience), `sub` becomes `userId`, `org_id` becomes `orgId`, role read from the `member` table.
- `src/worker.ts`: identity is passed as `authInfo.extra.identity`, and the factory builds a new `McpServer` for this request.
- `src/server.ts`: Zod checks the input (title 1–120 characters and so on), then `notesPrefix(identity)` builds the key.
- `src/notes-store.ts`: `NOTES.put("org:…:user:…:note:<new id>", …)`.
- Back to the model: a short text line plus `structuredContent` with the new note.

Questions to be ready for: Why is the server built per request? What does the model see if the title is empty? What stops the model from passing another user's id?

**3. One tenant-isolation decision: where the company comes from.**

- The company is **never** a tool argument. It is the company that was active in your session when you pressed **Allow**. Better Auth stores it with the consent (`consentReferenceId`) and copies it into the token as `org_id` (`customAccessTokenClaims` in `src/auth.ts`).
- Every KV key starts with that company and user (`src/tenant.ts`), and `list` only reads that prefix, so another company's keys can't come back.
- Membership is checked again on each request, so a removed user gets 403 at once.
- The proof is in `test/tenant-isolation.test.ts`: "one user cannot read, list or delete another user's note" and "removing a member blocks their very next request".

**4. One change you made.** Pick something **you** actually changed, refused or fixed after reviewing this AI draft. Ideas if you need a starting point: add the CIMD plugin; scope list-changed notifications per company; make the consent page warn that the client's name is self-chosen. Don't claim a change you didn't make.

---

## To learn later (be honest with yourself)

This code was **drafted by AI (Claude)** and tested only in Claude's Linux sandbox and with a headless browser there. Before you tag `step-04-done` and record the defence, you still need to:

- [ ] Run install, typecheck and tests on Windows and record your own numbers.
- [ ] Create KV and D1, apply the migration, set the secret, set `BETTER_AUTH_URL`, deploy.
- [ ] Connect from claude.ai / Claude Desktop **and** ChatGPT, sign in, save and list notes, take the screenshots.
- [ ] Check which registration method each app used (CIMD or DCR) and write it above.
- [ ] Understand, in your own words: OAuth 2.1 with PKCE, protected-resource metadata (RFC 9728), why the token has an `audience`, and why the role is read on every request instead of trusted from the token.
- [ ] Read `migrations/0001_better_auth.sql` and find the `organization`, `member` and `oauthConsent` tables.
- [ ] Try the optional SSO part of the step yourself if you have time (not done here).
- [ ] Record the project defence in your own words and add the link at the top of this file.

## Live test in the clients (2 Dec 2026)

- **Claude:** connector with "Sign in now". The Stockroom sign-in and consent pages opened, then `create_note` saved "Rate check" and `list_company_members` returned one member, the signed-in user, as **admin** (`claude.png`, email blurred).
- **ChatGPT desktop:** Settings > Plugins > MCPs, Streamable HTTP, then **Authenticate** (browser sign-in with the same account, "Authentication complete"). Before signing in, ChatGPT reported the tools as unavailable, which is the 401 working. After sign-in it saved a second "Rate check" note and listed the same admin member (`chatgpt.png`, email blurred).
- **Same user, same company:** `list_notes` afterwards showed both notes (18:54 UTC from Claude, 19:02 UTC from ChatGPT), because both apps act for the same user and company (`org:<orgId>:user:<userId>:note:` keys).
- **Registration method:** this server offers only Dynamic Client Registration (no `@better-auth/cimd`), so both apps registered with **DCR**.

## Reflection


- What I learned: The server must take the user and company from the verified token, then reload the role from D1 on every request so membership changes apply right away.
- What was hard, and how I got past it: Wrangler crashed with “ZodLazy is not a constructor” even though tests passed. Loading the worker with a dynamic import fixed startup, and signing in through both clients took a few tries.
- What I will learn next on my own: I will learn how SAML SSO can connect to this MCP authentication flow.
