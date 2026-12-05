// Run with: npm run eval:retrieval              (test embedder: offline, what CI runs)
//           npm run eval:retrieval -- --real    (bge-m3 on Workers AI: the real measure)
//           npm run eval:retrieval -- --real --sweep   (also try other thresholds)
//
// Measures retrieval on evals/retrieval.json, the same way search_sales_policy
// works: one passage per rule, the question and the passages embedded by the
// SAME model, cosine similarity, top 3, and abstain below the threshold.
//   found-in-top-3  an answerable question whose expected rule is among the
//                   top 3 results that pass the threshold
//   abstentions     an off-topic question where NOTHING passes the threshold
// Exits 1 if either number drops below evals/baseline.json for this embedder,
// so CI fails when a change makes retrieval worse.
// It ranks in memory (no database); the database search itself, under
// row-level security, is tested in test/search.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cosine, THRESHOLDS, TOP_K } from "../src/retrieval.ts";
import { embedTexts, loadPolicies } from "./retrieval-lib.mjs";

const real = process.argv.includes("--real");
const sweep = process.argv.includes("--sweep");
const embedder = real ? "bge-m3" : "test";
const root = join(import.meta.dirname, "..");
const { questions } = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8"));
const baseline = JSON.parse(readFileSync(join(root, "evals", "baseline.json"), "utf8"))[embedder];

// Embed every passage of every company once, and every question once.
const passagesBySet = {};
for (const set of [...new Set(questions.map((q) => q.company))]) {
  const passages = loadPolicies(set).flatMap((d) => d.rules.map((r) => ({ document: d.slug, line: r.line, text: r.content })));
  const vectors = await embedTexts(passages.map((p) => p.text), { real });
  passagesBySet[set] = passages.map((p, i) => ({ ...p, vector: vectors[i] }));
}
const qVectors = await embedTexts(questions.map((q) => q.question), { real });

// Rank each company's OWN passages only, like the tenant-scoped search.
const ranked = questions.map((q, i) =>
  passagesBySet[q.company]
    .map((p) => ({ document: p.document, line: p.line, similarity: cosine(qVectors[i], p.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, TOP_K),
);

function score(threshold) {
  let found = 0, answerable = 0, abstained = 0, offTopic = 0;
  const rows = questions.map((q, i) => {
    const kept = ranked[i].filter((r) => r.similarity >= threshold);
    const best = ranked[i][0];
    let ok;
    if (q.expect === "abstain") {
      offTopic++;
      ok = kept.length === 0;
      if (ok) abstained++;
    } else {
      answerable++;
      ok = kept.some((r) => r.document === q.expect.document && r.line === q.expect.line);
      if (ok) found++;
    }
    return { ok, q, best };
  });
  return { found, answerable, abstained, offTopic, rows };
}

const threshold = THRESHOLDS[embedder];
const result = score(threshold);
console.log(`Retrieval eval: ${questions.length} questions, embedder ${embedder}, threshold ${threshold}\n`);
for (const { ok, q, best } of result.rows) {
  const want = q.expect === "abstain" ? "abstain" : `${q.expect.document} #${q.expect.line}`;
  console.log(`${ok ? "PASS" : "FAIL"}  [${q.company}] ${q.question}\n      want ${want}; best ${best.document} #${best.line} (${best.similarity.toFixed(3)})`);
}
console.log(`\nfound-in-top-3: ${result.found}/${result.answerable}   abstentions: ${result.abstained}/${result.offTopic}`);
console.log(`baseline (${embedder}): found ${baseline.found}, abstained ${baseline.abstained}`);

if (sweep) {
  console.log("\nThreshold sweep (pick the one that keeps found-in-top-3 high AND abstains on off-topic questions):");
  for (let t = 0.2; t <= 0.801; t += 0.05) {
    const s = score(t);
    console.log(`  ${t.toFixed(2)}  found ${s.found}/${s.answerable}  abstained ${s.abstained}/${s.offTopic}`);
  }
}

if (result.found < baseline.found || result.abstained < baseline.abstained) {
  console.error("\nRetrieval got WORSE than the baseline. Fix it, or if the change is intended, update evals/baseline.json and explain why in NOTES.md.");
  process.exit(1);
}
console.log("\nRetrieval is at or above the baseline.");
