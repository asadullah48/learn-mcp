import { beforeAll, describe, expect, it } from "vitest";
import { callTool } from "../mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture, type TestRole } from "../helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "../oauth-helper";
import { testEmbed, toVectorLiteral } from "../../src/retrieval";
import aDiscounts from "../../policies/company-a/discounts.md?raw";
import aReturns from "../../policies/company-a/returns.md?raw";
import aCredit from "../../policies/company-a/credit-terms.md?raw";
import bDiscounts from "../../policies/company-b/discounts.md?raw";
import bReturns from "../../policies/company-b/returns.md?raw";
import bCredit from "../../policies/company-b/credit-terms.md?raw";

/**
 * Step 8: search by meaning, per company. Company A is on the SHARED database,
 * company B on its own DEDICATED database (step 7). Each loads its own sales
 * policies through add_policy_document, then:
 *   - the same question gets each company's OWN rule (A: 15%, B: 10%),
 *   - an off-topic question abstains,
 *   - A's search never returns B's passage, even B's exact words,
 *   - B's passages exist only in the dedicated database,
 *   - members can't add documents, and bad documents are refused clearly.
 * Embeddings come from the offline test embedder (EMBEDDER = "test").
 */

const B_SECRET = "Zed secret rule for company B only: the warehouse door code is 4471.";
const DISCOUNT_Q = "What is the biggest discount a salesperson can give without approval?";

let ali: TestUser;
let bea: TestUser;
let orgA = "";
let orgB = "";
let clientId = "";
let tokenA = "";
let tokenB = "";

const docs = (d: string, r: string, c: string) => [
  ["discounts", "Discounts", d],
  ["returns", "Returns", r],
  ["credit-terms", "Credit terms", c],
] as const;

async function countPassages(role: TestRole, orgId: string): Promise<number> {
  const db = await connectAs(role);
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query("select count(*)::int as n from policy_passages where org_id = $1", [orgId]);
    await db.query("rollback");
    return rows[0].n;
  } finally {
    await db.end();
  }
}

/** Gives a company's fixture products a description and its (test) embedding. */
async function describeProducts(role: TestRole, orgId: string) {
  const descriptions: Record<string, string> = {
    "Cold Box": "Insulated box that keeps vaccines and medicines cold during delivery",
    Tape: "Strong packing tape for sealing cartons",
  };
  const db = await connectAs(role);
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [name, text] of Object.entries(descriptions)) {
      await db.query("update products set description = $3, description_embedding = $4::vector where org_id = $1 and name = $2", [
        orgId,
        name,
        text,
        toVectorLiteral(testEmbed(text)),
      ]);
    }
    await db.query("commit");
  } finally {
    await db.end();
  }
}

describe.skipIf(!hasTestDb)("step 08 search by meaning, per company (shared + dedicated)", () => {
  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("Ali");
    bea = await signUp("Bea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);
    await insertFixture(orgA, "shared");
    // B is on the dedicated tier: route it there, and put its data only there.
    const shared = await connectAs("owner");
    try {
      await shared.query("begin");
      await shared.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      await shared.query(`insert into tenants (org_id, tier, database_binding) values ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`, [orgB]);
      await shared.query("commit");
    } finally {
      await shared.end();
    }
    await insertFixture(orgB, "dedicated");
    await describeProducts("owner", orgA);
    await describeProducts("dedicated-owner", orgB);
    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);

    for (const [document, title, text] of docs(aDiscounts, aReturns, aCredit)) {
      const r = await callTool("add_policy_document", { document, title, text }, bearer(tokenA));
      expect(r.body.result.isError, `A ${document}`).toBeFalsy();
    }
    for (const [document, title, text] of docs(bDiscounts, bReturns, bCredit)) {
      const r = await callTool("add_policy_document", { document, title, text }, bearer(tokenB));
      expect(r.body.result.isError, `B ${document}`).toBeFalsy();
    }
    const secret = await callTool("add_policy_document", { document: "internal", title: "Internal", text: `1. ${B_SECRET}` }, bearer(tokenB));
    expect(secret.body.result.isError).toBeFalsy();
  });

  it("the same question gets each company's own rule, cited by document and line", async () => {
    const a = await callTool("search_sales_policy", { question: DISCOUNT_Q }, bearer(tokenA));
    const b = await callTool("search_sales_policy", { question: DISCOUNT_Q }, bearer(tokenB));
    const top = (res: typeof a) => res.body.result.structuredContent.passages[0];
    expect(a.body.result.structuredContent.abstained).toBe(false);
    expect(top(a)).toMatchObject({ document: "discounts", line: 1 });
    expect(top(a).text).toContain("15%");
    expect(top(b)).toMatchObject({ document: "discounts", line: 1 });
    expect(top(b).text).toContain("10%");
    expect(a.body.result.content[0].text).toContain("(discounts, rule 1)");
    expect(a.body.result.structuredContent.passages.length).toBeLessThanOrEqual(3);
  });

  it("abstains on a question the policies don't cover", async () => {
    for (const token of [tokenA, tokenB]) {
      const res = await callTool("search_sales_policy", { question: "Who won the cricket match yesterday?" }, bearer(token));
      expect(res.body.result.structuredContent).toMatchObject({ abstained: true, passages: [] });
      expect(res.body.result.content[0].text).toContain("abstained");
    }
  });

  it("A's search never returns B's passage, even when asking with B's exact words", async () => {
    const res = await callTool("search_sales_policy", { question: B_SECRET }, bearer(tokenA));
    const seen = JSON.stringify(res.body.result);
    expect(seen).not.toContain("4471");
    expect(seen).not.toContain("internal");
    // B itself finds it, so the passage really exists.
    const own = await callTool("search_sales_policy", { question: B_SECRET }, bearer(tokenB));
    expect(own.body.result.structuredContent.passages[0].text).toBe(B_SECRET);
  });

  it("B's passages live only in the dedicated database, A's only in the shared one", async () => {
    expect(await countPassages("dedicated-owner", orgB)).toBe(16);
    expect(await countPassages("owner", orgB)).toBe(0);
    expect(await countPassages("owner", orgA)).toBe(15);
    expect(await countPassages("dedicated-owner", orgA)).toBe(0);
  });

  it("find_products finds a product by meaning, scoped to the company", async () => {
    const res = await callTool("find_products", { need: "something for keeping vaccines cold" }, bearer(tokenA));
    expect(res.body.result.isError).toBeFalsy();
    expect(res.body.result.structuredContent.products[0].name).toBe("Cold Box");
    const none = await callTool("find_products", { need: "cricket bat" }, bearer(tokenA));
    expect(none.body.result.structuredContent.abstained).toBe(true);
  });

  it("replacing a document bumps its version and removes the old rules", async () => {
    const text = "1. Discounts are paused this month.\n2. Ask the manager for anything else.";
    const res = await callTool("add_policy_document", { document: "discounts", title: "Discounts", text }, bearer(tokenA));
    expect(res.body.result.structuredContent).toMatchObject({ document: "discounts", version: 2, rules: 2 });
    const search = await callTool("search_sales_policy", { question: "Are discounts paused this month?" }, bearer(tokenA));
    const texts = search.body.result.structuredContent.passages.map((p: { text: string }) => p.text);
    expect(texts).toContain("Discounts are paused this month.");
    expect(texts.join(" ")).not.toContain("15%");
    expect(await countPassages("owner", orgA)).toBe(12); // 10 + 2, the old 5 discount rules are gone
  });

  it("refuses a member, a document without numbered rules, and duplicate rule numbers", async () => {
    const sara = await signUp("Sara");
    await addMember(orgA, sara.userId, "member");
    await setActiveCompany(sara, orgA);
    const saraToken = await connect(sara, clientId);
    const member = await callTool("add_policy_document", { document: "x", title: "X", text: "1. Anything." }, bearer(saraToken));
    expect(member.body.result.isError).toBe(true);
    expect(member.body.result.content[0].text).toContain("403");

    const prose = await callTool("add_policy_document", { document: "x", title: "X", text: "Just a paragraph." }, bearer(tokenA));
    expect(prose.body.result.content[0].text).toContain("No numbered rules");
    const dup = await callTool("add_policy_document", { document: "x", title: "X", text: "1. One.\n1. Again." }, bearer(tokenA));
    expect(dup.body.result.content[0].text).toContain("appears twice");
    const badId = await callTool("add_policy_document", { document: "Bad Id!", title: "X", text: "1. One." }, bearer(tokenA));
    expect(badId.body.result.isError).toBe(true);
  });
});
