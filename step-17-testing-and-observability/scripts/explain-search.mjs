// Run with: npm run explain:search -- <org-id> [--dedicated ENTERPRISE]
// Shows how Postgres runs the policy search for one company (EXPLAIN ANALYZE),
// with the 1,024 numbers of the vector shortened so the plan is readable.
// Read-only: it runs inside a transaction that is rolled back.
import pg from "pg";
import { testEmbed, toVectorLiteral } from "../src/retrieval.ts";

const args = process.argv.slice(2);
const orgId = args[0];
const d = args.indexOf("--dedicated");
const key = d > -1 ? `DEDICATED_${args[d + 1]}_MIGRATION_DATABASE_URL` : "MIGRATION_DATABASE_URL";
if (!orgId || !process.env[key]) {
  console.error("Usage: npm run explain:search -- <org-id> [--dedicated ENTERPRISE]   (needs the owner string in .env)");
  process.exit(1);
}
const client = new pg.Client({ connectionString: process.env[key] });
await client.connect();
try {
  await client.query("begin");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows: [stats] } = await client.query(
    "select (select count(*) from policy_passages where org_id = $1)::int as company_passages, (select extversion from pg_extension where extname = 'vector') as pgvector",
    [orgId],
  );
  console.log(`pgvector ${stats.pgvector}, this company has ${stats.company_passages} passages\n`);
  // Any query vector shows the plan; the plan does not depend on the numbers.
  const vector = toVectorLiteral(testEmbed("discount without approval"));
  const { rows } = await client.query(
    `explain analyze select p.line from policy_passages p
      where p.org_id = $1 order by p.embedding <=> $2::vector limit 3`,
    [orgId, vector],
  );
  console.log(rows.map((r) => r["QUERY PLAN"].replace(/'\[[^\]]{60,}\]'/g, "'[...1024 numbers...]'")).join("\n"));
} finally {
  await client.query("rollback").catch(() => {});
  await client.end();
}
