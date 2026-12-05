// Run with: npm run embed -- <org-id> <a|b> [--dedicated <NAME>] [--test-embedder]
//
// Loads one sample company's sales policies (policies/company-a or company-b)
// into a company, ONE PASSAGE PER RULE, each with its bge-m3 embedding, and
// embeds that company's product descriptions too (for find_products).
//   --dedicated ENTERPRISE  write to the company's dedicated database
//                           (DEDICATED_ENTERPRISE_MIGRATION_DATABASE_URL)
//   --test-embedder         use the offline test embedder instead of bge-m3
//                           (only for a throwaway test branch: the live
//                           server searches with bge-m3, and vectors from
//                           two different models must never be mixed)
// Runs as the OWNER from .env (MIGRATION_DATABASE_URL), with the company set
// for the transaction AND named in every query (the Neon owner can bypass
// row-level security). Re-running replaces each document (version + 1).
// Workers AI is called with WORKERS_AI_ACCOUNT_ID / WORKERS_AI_API_TOKEN from
// .env; the token is never printed.
import pg from "pg";
import { toVectorLiteral } from "../src/retrieval.ts";
import { embedTexts, loadPolicies } from "./retrieval-lib.mjs";

const args = process.argv.slice(2);
const [orgId, set] = args;
const usage = "Usage: npm run embed -- <org-id> <a|b> [--dedicated ENTERPRISE] [--test-embedder]";
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || !/^[ab]$/.test(set ?? "")) {
  console.error(usage);
  process.exit(1);
}
const dIndex = args.indexOf("--dedicated");
const dedicated = dIndex > -1 ? args[dIndex + 1] : undefined;
if (dIndex > -1 && !/^[A-Z0-9_]{1,40}$/.test(dedicated ?? "")) {
  console.error(usage);
  process.exit(1);
}
const real = !args.includes("--test-embedder");
const urlKey = dedicated ? `DEDICATED_${dedicated}_MIGRATION_DATABASE_URL` : "MIGRATION_DATABASE_URL";
const url = process.env[urlKey];
if (!url) {
  console.error(`${urlKey} is not set. Put the OWNER connection string in .env.`);
  process.exit(1);
}

const documents = loadPolicies(set);
const ruleTexts = documents.flatMap((d) => d.rules.map((r) => r.content));

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  // Read the product descriptions first (no transaction needed for a read).
  await client.query("begin");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const products = (
    await client.query("select product_id, description from products where org_id = $1 and description is not null order by product_id", [orgId])
  ).rows;
  await client.query("commit");

  // Embed OUTSIDE the write transaction, so a slow model call holds no locks.
  console.log(`Embedding ${ruleTexts.length} rules and ${products.length} product descriptions with ${real ? "bge-m3 (Workers AI)" : "the TEST embedder"}...`);
  const vectors = await embedTexts([...ruleTexts, ...products.map((p) => p.description)], { real });
  const ruleVectors = vectors.slice(0, ruleTexts.length);
  const productVectors = vectors.slice(ruleTexts.length);

  await client.query("begin");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  let v = 0;
  for (const doc of documents) {
    const { rows } = await client.query(
      `insert into policy_documents (org_id, slug, title, version, updated_at, updated_by)
       values ($1, $2, $3, 1, now(), 'npm run embed')
       on conflict (org_id, slug) do update
         set title = excluded.title, version = policy_documents.version + 1, updated_at = now(), updated_by = excluded.updated_by
       returning document_id, version`,
      [orgId, doc.slug, doc.title],
    );
    await client.query("delete from policy_passages where org_id = $1 and document_id = $2", [orgId, rows[0].document_id]);
    for (const rule of doc.rules) {
      await client.query(
        "insert into policy_passages (org_id, document_id, line, content, embedding) values ($1, $2, $3, $4, $5::vector)",
        [orgId, rows[0].document_id, rule.line, rule.content, toVectorLiteral(ruleVectors[v++])],
      );
    }
    console.log(`  ${doc.slug}: ${doc.rules.length} rules (version ${rows[0].version})`);
  }
  for (let i = 0; i < products.length; i++) {
    await client.query("update products set description_embedding = $3::vector where org_id = $1 and product_id = $2", [
      orgId,
      products[i].product_id,
      toVectorLiteral(productVectors[i]),
    ]);
  }
  await client.query("commit");
  console.log(`Done: company ${orgId} now has ${documents.length} policy documents and ${products.length} embedded products.`);
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error(`FAILED ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
