/**
 * Search by meaning: the plain parts, shared by the Worker (src/embed.ts,
 * src/policies.ts) and the Node scripts (npm run embed, npm run eval:retrieval).
 * No imports and no Workers APIs, so Node can load this file directly.
 *
 * Words to know (book lessons 19.13 to 19.16):
 *   passage    one short piece of a document. Here: ONE numbered rule.
 *   embedding  1,024 numbers a model makes from a text; similar meaning gives
 *              similar numbers.
 *   cosine     how closely two embeddings point the same way: 1 = same
 *              meaning, around 0 = unrelated. pgvector's `<=>` is the cosine
 *              DISTANCE, which is 1 - similarity.
 *   threshold  the lowest similarity a search accepts. Below it the tool
 *              abstains: it says the policies don't cover the question
 *              instead of returning the "least bad" rule.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

export type EmbedderName = "bge-m3" | "test";

/**
 * The threshold depends on the embedder, because each model spreads its
 * similarities differently. bge-m3: tuned with `npm run eval:retrieval -- --real`
 * (see NOTES.md). test: tuned on the same question set with the test embedder.
 */
export const THRESHOLDS: Record<EmbedderName, number> = { "bge-m3": 0.5, test: 0.2 };

/** Most passages one search returns. */
export const TOP_K = 3;

/** Limits for add_policy_document, so one call can't flood the database or the AI bill. */
export const MAX_RULES = 40;
export const MAX_DOCUMENT_CHARS = 12_000;

export interface Rule {
  /** The rule's own number, which is the line the search cites. */
  line: number;
  content: string;
}

export class PolicyFormatError extends Error {}

/**
 * Splits a policy into ONE PASSAGE PER RULE. A rule is a line that starts
 * with its number: "3. Returns are accepted within 14 days." Lines that are
 * not numbered (a title, blank lines) are skipped; a rule may continue on the
 * next lines until the next number. Why one rule per passage: a citation then
 * points at exactly one rule, and a long rule can't bury a short one.
 */
export function splitRules(text: string): Rule[] {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyFormatError(`The document is too long (${text.length} characters, the limit is ${MAX_DOCUMENT_CHARS}). Split it into smaller documents.`);
  }
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(\d{1,3})[.)]\s+(.*\S)\s*$/.exec(raw);
    if (m) {
      rules.push({ line: Number(m[1]), content: m[2] });
    } else if (rules.length > 0 && raw.trim() !== "" && /^\s+/.test(raw)) {
      // An indented line continues the rule above it.
      rules[rules.length - 1].content += " " + raw.trim();
    }
  }
  if (rules.length === 0) throw new PolicyFormatError('No numbered rules found. Write one rule per line, starting with its number, like "1. ...".');
  if (rules.length > MAX_RULES) throw new PolicyFormatError(`Too many rules (${rules.length}, the limit is ${MAX_RULES}).`);
  const seen = new Set<number>();
  for (const r of rules) {
    if (r.line < 1 || r.line > 500) throw new PolicyFormatError(`Rule number ${r.line} is out of range (1-500).`);
    if (seen.has(r.line)) throw new PolicyFormatError(`Rule number ${r.line} appears twice.`);
    if (r.content.length > 1000) throw new PolicyFormatError(`Rule ${r.line} is longer than 1,000 characters.`);
    seen.add(r.line);
  }
  return rules;
}

/**
 * Checks what an embeddings model returned: exactly `count` vectors of exactly
 * 1,024 finite numbers. Fails LOUDLY otherwise, because a wrong length would
 * be refused by vector(1024) at best, and silently compare nonsense at worst.
 */
export function checkVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`Embedding failed: expected ${count} vectors, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`);
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error(`Embedding failed: every vector must have exactly ${DIMENSIONS} numbers (got ${Array.isArray(v) ? v.length : typeof v}).`);
    }
  }
  return vectors as number[][];
}

const STOP = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may me my of on or our the their them they this to was we what when which who will with you your".split(" "),
);

/** Lower-case words with a very small stemmer ("returns" -> "return"). */
function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

/** FNV-1a: a tiny, stable string hash. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * The TEST embedder: deterministic, offline, free. It counts words into 1,024
 * buckets and normalises, so texts that share words point the same way. It
 * knows nothing about meaning ("cold" and "chilled" are unrelated to it), so
 * it is only for tests and CI, never for real answers. Same input, same
 * output, on every machine.
 */
export function testEmbed(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  for (const w of words(text)) v[hash(w) % DIMENSIONS] += 1;
  const norm = Math.hypot(...v);
  if (norm === 0) {
    v[0] = 1; // an empty text still gets a valid unit vector
    return v;
  }
  return v.map((x) => x / norm);
}

/** Cosine similarity of two vectors (1 = same direction). */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** pgvector's text format: "[0.1,0.2,...]". Sent as a $n parameter, never pasted into SQL. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
