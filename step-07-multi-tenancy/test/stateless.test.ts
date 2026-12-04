import { expect, it } from "vitest";
import { callTool } from "./mcp-client";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

// The MCP handler is created once per Worker, but every request gets a fresh
// server built from ITS OWN verified identity. 20 interleaved calls from two
// users must each see only their own company, which proves no request data is
// kept in the Worker's memory between requests.
it("20 concurrent calls from two users each see their own company", async () => {
  const clientId = await registerClient();
  const ali = await signUp("Ali");
  const sara = await signUp("Sara");
  const tokens = { [ali.email]: await connect(ali, clientId), [sara.email]: await connect(sara, clientId) };
  const callers = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? ali.email : sara.email));
  const results = await Promise.all(callers.map((email) => callTool("list_company_members", {}, bearer(tokens[email]))));
  results.forEach(({ body }, i) => {
    const emails = body.result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails).toEqual([callers[i]]);
  });
});
