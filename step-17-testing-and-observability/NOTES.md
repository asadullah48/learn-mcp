Live /mcp URL: (not deployed yet)
Done when: (you write this sentence)

# Step 17 notes

## Run, test, deploy

Run these inside `step-17-testing-and-observability/` once the step code exists (copied from step 16):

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
| All tests | not run yet | not run yet |
| Evals (automated, `npm run evals`) | not run yet | n/a |

## Screenshots

Save real screenshots in this folder as `step-17-testing-and-observability/claude.png` and
`step-17-testing-and-observability/chatgpt.png`, showing passing CI, your eval results, and a trace of a tool call. Crop out anything private. Claude
never creates or edits these.

## Architecture check

`ARCHITECTURE.md` (the server's boundaries, each rule decided by you) and
`scripts/check-architecture.sh` (run in CI) live in this folder.

Failure the check printed for my deliberate driver import (paste the real output):

```
(not run yet)
```

## CI location

GitHub only runs workflows from `.github/workflows/` at the repo root. The draft
workflow will be kept in this step folder; moving it to the root is your decision.

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- (list the parts you can't yet explain in your own words)

## Reflection

Three lines in your own words (this section stays last):

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
