import { withSpan } from "./observability";
import { checkVectors, EMBEDDING_MODEL, testEmbed, THRESHOLDS, type EmbedderName } from "./retrieval";

/**
 * embed(): texts in, 1,024-number vectors out.
 *
 *   EMBEDDER = "bge-m3"  the real model, @cf/baai/bge-m3 on Workers AI, through
 *                        the Worker's AI binding (no API token in the Worker).
 *   EMBEDDER = "test"    the offline test embedder (src/retrieval.ts), set by
 *                        vitest.config.ts so tests and CI need no network.
 *
 * The question and the passages MUST be embedded by the same model: each model
 * has its own "map" of meaning, and a distance between points on two different
 * maps means nothing. So the passages are stored by the same model the search
 * uses, and the eval and the threshold are per model.
 */

export class EmbeddingError extends Error {}

export function embedderName(env: Env): EmbedderName {
  return env.EMBEDDER === "test" ? "test" : "bge-m3";
}

/** The similarity below which a search abstains, for the model in use. */
export function threshold(env: Env): number {
  return THRESHOLDS[embedderName(env)];
}

/** Workers AI takes a batch of texts per call; keep batches small. */
const BATCH = 50;

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (embedderName(env) === "test") return texts.map(testEmbed);
  if (!env.AI) throw new EmbeddingError("The AI binding is not configured, so text can't be embedded.");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    let result: unknown;
    try {
      result = await withSpan(
        "ai.embed",
        { requestId: "embed" },
        () => env.AI.run(EMBEDDING_MODEL, { text: batch, truncate_inputs: true }),
        { batchSize: batch.length },
      );
    } catch (err) {
      throw new EmbeddingError(`Workers AI could not embed the text: ${err instanceof Error ? err.message : String(err)}`);
    }
    // checkVectors fails loudly unless every vector has exactly 1,024 numbers.
    out.push(...checkVectors((result as { data?: unknown }).data, batch.length));
  }
  return out;
}
