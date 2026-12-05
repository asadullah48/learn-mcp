// Puts one company on a tier. Only the OWNER can write the tenants table.
//
//   npm run tenant:set -- <org-id> dedicated HYPERDRIVE_ENTERPRISE
//   npm run tenant:set -- <org-id> shared
//
// Find the org id with list_my_companies in Claude, or with:
//   npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "select id, name from organization"
//
// This only changes WHERE the server looks for that company's data. It does
// not copy any data: a company moved to its own database starts empty there
// (seed it with `npm run seed:mine -- <org-id> --dedicated ENTERPRISE`).
// Reads MIGRATION_DATABASE_URL (the shared database) from .env.
import pg from "pg";

const [orgId, tier, binding] = process.argv.slice(2);
const usage = "Usage: npm run tenant:set -- <org-id> dedicated HYPERDRIVE_<NAME>   or   <org-id> shared";
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || !["shared", "dedicated"].includes(tier)) {
  console.error(usage);
  process.exit(1);
}
if (tier === "dedicated" && !/^HYPERDRIVE_[A-Z0-9_]{1,40}$/.test(binding ?? "")) {
  console.error("A dedicated company needs a Hyperdrive binding name such as HYPERDRIVE_ENTERPRISE.\n" + usage);
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Put the OWNER connection string for the shared database in .env.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin");
  // Row-level security is forced on tenants too, so even the owner names the company.
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(
    `insert into tenants (org_id, tier, database_binding) values ($1, $2, $3)
     on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding`,
    [orgId, tier, tier === "dedicated" ? binding : null],
  );
  await client.query("commit");
  console.log(`Company ${orgId} is now on the ${tier} tier${tier === "dedicated" ? ` (${binding})` : ""}.`);
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error(`FAILED ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
