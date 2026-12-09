// Checks the SQL in src/ for a company filter on every business table.
//
// Why this exists: row-level security hides another company's rows even when
// a query forgets `org_id = $1`, so the data matrix stays green and can't see
// that bug. This check reads the queries themselves, so it catches it. It needs
// no database and runs first in `npm test`.
//
// The rule, for every SQL string that touches a business table:
//   1. the query compares org_id with $1 somewhere (the verified company), and
//   2. every business table it names (by alias, or bare) appears in an
//      org_id comparison, so a join can't pull rows from another company.
//   An insert must list org_id as its first column.
// It is a lint, not a proof: it reads text, so keep queries simple and let the
// data matrix and row-level security stay the other two layers.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TABLES = ["staging.flat_sales", "order_items", "orders", "customers", "products", "categories", "company_settings", "tenants", "policy_documents", "policy_passages", "company_playbooks", "imports", "import_rows", "sales_reports", "event_outbox", "company_billing"];
const TABLE_RE = new RegExp(String.raw`\b(from|join|into|update)\s+(${TABLES.map((t) => t.replace(".", "\\.")).join("|")})\b(?:\s+(?:as\s+)?(?!on\b|where\b|join\b|left\b|right\b|inner\b|cross\b|group\b|order\b|limit\b|set\b|using\b|values\b)([a-z_][a-z0-9_]*))?`, "gi");
const SQL_START = /^\s*(\$\{\w+\}\s*)?(with|select|insert|update|delete)\b/i;

/** Every template literal or double-quoted string in a file that looks like SQL. */
export function sqlStrings(source) {
  const found = [];
  for (const m of source.matchAll(/`([^`]*)`/g)) if (SQL_START.test(m[1])) found.push(m[1]);
  for (const m of source.matchAll(/"((?:select|insert|update|delete|with)\b[^"\n]*)"/gi)) found.push(m[1]);
  return found;
}

/** The problems in one query, or an empty list. */
export function problemsIn(sql) {
  const text = sql.replace(/--[^\n]*/g, " ");
  const refs = [...text.matchAll(TABLE_RE)];
  if (refs.length === 0) return [];
  const problems = [];
  const lower = text.toLowerCase();
  if (/^\s*insert\b/i.test(text)) {
    if (!/insert\s+into\s+[a-z_.]+\s*\(\s*org_id\b/i.test(text)) problems.push("an insert must list org_id first");
    return problems;
  }
  if (!/\borg_id\s*=\s*\$1\b/i.test(text)) problems.push("no `org_id = $1`: nothing ties it to the verified company");
  for (const [, , table, alias] of refs) {
    const scoped = alias
      ? new RegExp(String.raw`\b${alias}\.org_id\s*=|=\s*${alias}\.org_id\b`, "i").test(lower)
      : /\borg_id\s*=\s*\$1\b/i.test(lower);
    if (!scoped) problems.push(`${table}${alias ? ` (as ${alias})` : ""} is not filtered by org_id`);
  }
  return problems;
}

/** Checks every .ts file in a folder. Returns "file: problem" lines. */
export function checkFolder(dir) {
  const out = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const sql of sqlStrings(source)) {
      for (const p of problemsIn(sql)) out.push(`${file}: ${p}\n    ${sql.trim().split("\n").slice(0, 3).join("\n    ")}`);
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = checkFolder(fileURLToPath(new URL("../src", import.meta.url)));
  if (problems.length) {
    console.error(`Query scope check FAILED (${problems.length}):\n` + problems.join("\n"));
    process.exit(1);
  }
  console.log("Query scope check passed: every business query is filtered by org_id.");
}
