import type { Client } from "pg";
import { forTenant } from "./db";
import { embed, threshold } from "./embed";
import { splitRules, TOP_K, toVectorLiteral } from "./retrieval";
import type { TenantContext } from "./tenant";

/**
 * Search by meaning over the company's sales policies and product
 * descriptions (step 8). Every query:
 *   - runs inside forTenant(): the company's own database (shared or
 *     dedicated) with app.tenant_id set for one transaction, so row-level
 *     security applies, and
 *   - ALSO filters by org_id = $1 (the verified company), so a missing policy
 *     could never widen it (scripts/check-query-scope.mjs checks this).
 * The company never comes from tool input.
 *
 * Embedding happens BEFORE the transaction opens, so a slow model call never
 * holds a database connection.
 */

export interface PolicyHit {
  document: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

export interface PolicySearchResult {
  abstained: boolean;
  threshold: number;
  passages: PolicyHit[];
  /** The best similarity seen, even when it was below the threshold (useful for tuning). */
  best_similarity: number | null;
}

const round = (x: number) => Math.round(x * 1000) / 1000;

type RawPassage = { document: string; title: string; line: number; text: string; similarity: number };

/** The nearest passages of ONE company. Takes a client so the query check can run it with RLS off. */
export async function nearestPassages(db: Client, orgId: string, vector: number[], k = TOP_K): Promise<RawPassage[]> {
  const { rows } = await db.query<RawPassage>(
    // <=> is cosine DISTANCE; similarity = 1 - distance. ORDER BY the
    // distance itself so an HNSW index can be used on big tables.
    `select d.slug as document, d.title, p.line, p.content as text,
            (1 - (p.embedding <=> $2::vector))::float8 as similarity
       from policy_passages p
       join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
      where p.org_id = $1 and d.org_id = $1
      order by p.embedding <=> $2::vector
      limit $3`,
    [orgId, toVectorLiteral(vector), k],
  );
  return rows;
}

export async function searchPolicy(env: Env, tenant: TenantContext, question: string): Promise<PolicySearchResult> {
  const [vector] = await embed(env, [question]);
  const rows = await forTenant(env, tenant, (db) => nearestPassages(db, tenant.orgId, vector));
  const t = threshold(env);
  const passages = rows.filter((r) => r.similarity >= t).map((r) => ({ ...r, similarity: round(r.similarity) }));
  return {
    abstained: passages.length === 0,
    threshold: t,
    passages,
    best_similarity: rows.length ? round(rows[0].similarity) : null,
  };
}

export interface ProductHit {
  name: string;
  description: string;
  list_price: number;
  similarity: number;
}

/** The products of ONE company nearest to a need. Takes a client for the same reason. */
export async function nearestProducts(db: Client, orgId: string, vector: number[], limit: number): Promise<ProductHit[]> {
  const { rows } = await db.query<ProductHit>(
    `select name, coalesce(description, '') as description, list_price::float8 as list_price,
            (1 - (description_embedding <=> $2::vector))::float8 as similarity
       from products
      where org_id = $1 and description_embedding is not null
      order by description_embedding <=> $2::vector
      limit $3`,
    [orgId, toVectorLiteral(vector), limit],
  );
  return rows;
}

export async function findProducts(
  env: Env,
  tenant: TenantContext,
  description: string,
  limit: number,
): Promise<{ products: ProductHit[]; abstained: boolean; threshold: number; not_embedded: number }> {
  const [vector] = await embed(env, [description]);
  const { rows, notEmbedded } = await forTenant(env, tenant, async (db) => {
    const rows = await nearestProducts(db, tenant.orgId, vector, limit);
    const missing = await db.query<{ n: number }>(
      "select count(*)::int as n from products where org_id = $1 and description_embedding is null",
      [tenant.orgId],
    );
    return { rows, notEmbedded: missing.rows[0].n };
  });
  const t = threshold(env);
  const products = rows.filter((r) => r.similarity >= t).map((r) => ({ ...r, similarity: round(r.similarity) }));
  return { products, abstained: products.length === 0, threshold: t, not_embedded: notEmbedded };
}

export interface AddedDocument {
  document: string;
  title: string;
  version: number;
  rules: number;
}

/**
 * Adds a policy document, or REPLACES the company's previous version of it:
 * split into one passage per rule, embed, then in ONE transaction upsert the
 * document (version + 1) and swap all its passages. If anything fails, the
 * old version stays exactly as it was. Admin-only (checked by the tool).
 */
export async function addPolicyDocument(
  env: Env,
  tenant: TenantContext,
  slug: string,
  title: string,
  text: string,
): Promise<AddedDocument> {
  const rules = splitRules(text); // throws PolicyFormatError with a clear message
  const vectors = await embed(env, rules.map((r) => r.content));
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ document_id: string; version: number }>(
      `insert into policy_documents (org_id, slug, title, version, updated_at, updated_by)
       values ($1, $2, $3, 1, now(), $4)
       on conflict (org_id, slug) do update
         set title = excluded.title, version = policy_documents.version + 1,
             updated_at = now(), updated_by = excluded.updated_by
       returning document_id, version`,
      [tenant.orgId, slug, title, tenant.userId],
    );
    const { document_id, version } = rows[0];
    await db.query("delete from policy_passages where org_id = $1 and document_id = $2", [tenant.orgId, document_id]);
    for (let i = 0; i < rules.length; i++) {
      await db.query(
        `insert into policy_passages (org_id, document_id, line, content, embedding)
         values ($1, $2, $3, $4, $5::vector)`,
        [tenant.orgId, document_id, rules[i].line, rules[i].content, toVectorLiteral(vectors[i])],
      );
    }
    return { document: slug, title, version, rules: rules.length };
  });
}
