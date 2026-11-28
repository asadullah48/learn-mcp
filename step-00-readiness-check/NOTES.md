## Check 2: Environment Variables

The variable prints nothing in a new PowerShell window because it was created only for the original PowerShell process. Environment variables set with `$env:STOCKROOM_ENV = "dev"` exist only for that running session and any child processes started from it.

When a completely new PowerShell window is opened, it starts as a separate process with its own fresh environment, so the temporary variable is not available there. To make the variable available in every new PowerShell window, it must be saved permanently, such as with `setx` or through the Windows Environment Variables settings.

The key concept is that environment variables belong to a specific running process unless they are stored permanently.

## Tool versions

Measured on 2026-11-27.

| Tool | Version |
| --- | --- |
| Node.js | v24.22.1 |
| npm | 12.2.0 |
| Git | 2.56.0.windows.3 |
| Wrangler (`npx wrangler --version`) | 4.168.0 |

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub |  |  |
| 2. The terminal |  |  |
| 3. Reading TypeScript |  |  |
| 4. HTTP, JSON and APIs |  |  |
| 5. SQL basics |  |  |
| 6. Keeping secrets safe |  |  |
| 7. Working with Claude in a Claude project |  |  |
