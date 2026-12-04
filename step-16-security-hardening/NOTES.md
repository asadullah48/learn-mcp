Live /mcp URL: (not deployed yet)
Done when: (you write this sentence)

# Step 16 notes

## Run, test, deploy

Run these inside `step-16-security-hardening/` once the step code exists (copied from step 15):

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
| `test/confirmation.test.ts` (unit, Node 22, Vitest 3.2.4, outside the Workers runtime) | not needed (no database) | 24 of 24 passed on 1 Dec 2026 |
| Integration and cross-tenant tests over MCP | not run yet | not run yet |

The unit run was in a scratch folder in Claude's cloud workspace, outside this repo,
with a strict TypeScript 5.9 type check (clean). It has not yet run in the Workers
runtime or with TypeScript 7; that happens once the step 15 code is copied in.

## Screenshots

Save real screenshots in this folder as `step-16-security-hardening/claude.png` and
`step-16-security-hardening/chatgpt.png`, showing a refused request (wrong token or another user's data) and the injection test passing, plus the server working. Crop out anything private. Claude
never creates or edits these.

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- (list the parts you can't yet explain in your own words)

## Reflection

Three lines in your own words (this section stays last):

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
