// Shared by `npm run embed` and `npm run eval:retrieval` (Node, not the Worker).
// The splitting, test embedder, vector check and thresholds come from
// src/retrieval.ts, the SAME file the Worker uses, so a script can never split
// or embed differently from the server. (Node 22.18+ runs .ts files directly.)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkVectors, EMBEDDING_MODEL, splitRules, testEmbed } from "../src/retrieval.ts";

export const POLICIES_DIR = join(import.meta.dirname, "..", "policies");

/** The documents of one sample company ("a" or "b"): [{ slug, title, rules }]. */
export function loadPolicies(set) {
  if (!/^[a-z]$/.test(set ?? "")) throw new Error('The policy set is a single letter: "a" or "b".');
  const dir = join(POLICIES_DIR, `company-${set}`);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const title = /^#\s+(.+)$/m.exec(text)?.[1].trim() ?? file.replace(/\.md$/, "");
      return { slug: file.replace(/\.md$/, ""), title, rules: splitRules(text) };
    });
}

/**
 * Embeds texts with the test embedder (offline) or with bge-m3 through the
 * Workers AI REST API. The REST call needs WORKERS_AI_ACCOUNT_ID and
 * WORKERS_AI_API_TOKEN (a token with only "Workers AI: Read"), read from the
 * git-ignored .env. Named so on purpose: Wrangler picks up a
 * CLOUDFLARE_API_TOKEN it finds and would use it for deploys too.
 */
export async function embedTexts(texts, { real }) {
  if (!real) return texts.map(testEmbed);
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) {
    throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env to use the real model (see .env.example).");
  }
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.success) {
      const why = body.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Workers AI refused the request: ${why}`);
    }
    out.push(...checkVectors(body.result?.data, batch.length)); // exactly 1,024 numbers each, or fail loudly
  }
  return out;
}
