import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool } from "./mcp-client";
import { addMember, companyOf, hasTestDb, insertFixture, onHand, removeFromCompany, setRole } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import worker from "../src/worker";
import { BATCH_SIZE, isImportMessage, parseCsv, processDeadLetter, processImportMessage, readImportCsv, rowProblem, type ImportMessage } from "../src/imports";
import sampleCsv from "../samples/stock-count-sample.csv?raw";
import demoCsv from "../samples/weekly-count-demo.csv?raw";

// The stock count import (extra 2): Cloudflare Queues. The tests catch what
// the tool sends to the queue, then run the consumer on those exact messages,
// so every case (repeats, demotion or removal mid-import, dead letters) is
// deterministic.
const HEADER = "sku,counted_qty";
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

/** Calls import_stock_count and returns the messages it put on the queue. */
async function importAndCapture(csv: string, token: string) {
  const sent: ImportMessage[] = [];
  const spy = vi.spyOn(env.STOCK_COUNTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportMessage);
    return undefined as never;
  });
  const res = await callTool("import_stock_count", { csv }, bearer(token));
  spy.mockRestore();
  return { res, sent, importId: res.body.result?.structuredContent?.import_id as string };
}

const status = async (token: string, importId: string) =>
  (await callTool("get_stock_count_status", { import_id: importId }, bearer(token))).body.result.structuredContent.imports[0];

afterEach(() => vi.restoreAllMocks());

describe("stock count CSV checks (unit)", () => {
  it("reads quoted fields and Windows line endings", () => {
    expect(parseCsv('sku,counted_qty\r\n"TAPE-48","5"\r\n')).toEqual([
      ["sku", "counted_qty"],
      ["TAPE-48", "5"],
    ]);
  });

  it("refuses a wrong header, an empty file and too many rows, with a clear message", () => {
    expect(() => readImportCsv("product,qty\nTAPE-48,1")).toThrow(/first line must be exactly/);
    expect(() => readImportCsv(HEADER + "\n")).toThrow(/no rows/);
    expect(() => readImportCsv([HEADER, ...Array.from({ length: 2001 }, () => "TAPE-48,1")].join("\n"))).toThrow(/limit is 2000/);
  });

  it("finds row problems without a database", () => {
    const rows = readImportCsv([HEADER, "TAPE 48,1", "TAPE-48,-1", "TAPE-48,2.5", "TAPE-48,0"].join("\n"));
    expect(rowProblem(rows[0])).toMatch(/characters a SKU can't have/);
    expect(rowProblem(rows[1])).toMatch(/whole number/);
    expect(rowProblem(rows[2])).toMatch(/whole number/);
    expect(rowProblem(rows[3])).toBeNull(); // counting zero is allowed
  });

  it("the sample CSV reads cleanly and has exactly one bad-number row (the unknown SKU fails later)", () => {
    const rows = readImportCsv(sampleCsv);
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => rowProblem(r) !== null).map((r) => r.n)).toEqual([6]);
  });

  it("the demo CSV (for the seeded demo data) also has exactly one bad-number row", () => {
    const rows = readImportCsv(demoCsv);
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => rowProblem(r) !== null).map((r) => r.n)).toEqual([6]);
  });

  it("refuses a queue message with a bad shape", () => {
    const ok = { envelope: { orgId: "org1", userId: "u1", requestId: "r" }, importId: crypto.randomUUID(), rows: [{ n: 1, sku: "A", counted_qty: 1 }] };
    expect(isImportMessage(ok)).toBe(true);
    expect(isImportMessage({ ...ok, importId: "x" })).toBe(false);
    expect(isImportMessage({ ...ok, rows: [] })).toBe(false);
    expect(isImportMessage({ ...ok, rows: Array.from({ length: BATCH_SIZE + 1 }, () => ok.rows[0]) })).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("stock count import through the queue (with the test database)", () => {
  let clientId = "";
  let boss: TestUser, rival: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";

  beforeAll(async () => {
    clientId = await registerClient();
    boss = await signUp("CountBoss");
    rival = await signUp("CountRival");
    orgA = await companyOf(boss.userId);
    orgB = await companyOf(rival.userId);
    await insertFixture(orgA);
    await insertFixture(orgB, " (B)");
    tokenA = await connect(boss, clientId);
    tokenB = await connect(rival, clientId);
  });

  it("the sample: 4 counts applied, 2 rows failed with reasons, stock set to exactly the counts", async () => {
    const { res, sent, importId } = await importAndCapture(sampleCsv, tokenA);
    expect(res.body.result.structuredContent).toMatchObject({ rows: 6, batches: 1 });
    expect(sent).toHaveLength(1);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    const s = await status(tokenA, importId);
    expect(s).toMatchObject({ status: "finished", rows_done: 4, rows_failed: 2, finished: true });
    expect(s.failures.map((f: { row: number }) => f.row)).toEqual([5, 6]);
    expect(s.failures[0].reason).toContain("GHOST-99");
    expect(await onHand(orgA, "TAPE-48")).toBe(40);
    expect(await onHand(orgA, "BOX-L")).toBe(280);
    expect(await onHand(orgA, "ICE-PACK")).toBe(6);
    expect(await onHand(orgA, "LABEL-A6")).toBe(480);

    // At-least-once delivery: the same message again changes nothing.
    expect(await processImportMessage(env, sent[0])).toBe("skipped");
    expect(await onHand(orgA, "TAPE-48")).toBe(40);
  });

  it("a repeated message while the import is still running adds nothing twice", async () => {
    const rows = Array.from({ length: 55 }, (_, i) => (i === 0 ? "TAPE-48,77" : "LABEL-A6,99"));
    const { sent, importId } = await importAndCapture([HEADER, ...rows].join("\n"), tokenA);
    expect(sent).toHaveLength(2);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    expect(await processImportMessage(env, sent[0])).toBe("written"); // re-delivered: rows already claimed
    expect(await onHand(orgA, "TAPE-48")).toBe(77);
    expect((await status(tokenA, importId)).rows_done).toBe(50);
    expect(await processImportMessage(env, sent[1])).toBe("written");
    expect(await status(tokenA, importId)).toMatchObject({ status: "finished", rows_done: 55 });
  });

  it("if the queue refuses the rows, the import is marked refused (not stuck running) and stock is unchanged", async () => {
    const before = await onHand(orgA, "TAPE-48");
    vi.spyOn(env.STOCK_COUNTS, "sendBatch").mockRejectedValue(new Error("queue unavailable"));
    const res = await callTool("import_stock_count", { csv: `${HEADER}\nTAPE-48,1` }, bearer(tokenA));
    vi.restoreAllMocks();
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("could not be queued");
    const importId = /import ([0-9a-f-]{36})/.exec(text(res.body))?.[1] ?? "";
    expect(await status(tokenA, importId)).toMatchObject({ status: "refused", rows_done: 0 });
    expect(await onHand(orgA, "TAPE-48")).toBe(before);
  });

  it("staff can't import a count (403)", async () => {
    const clerk = await signUp("CountClerk");
    await addMember(orgA, clerk.userId, "member");
    await setActiveCompany(clerk, orgA);
    const res = await callTool("import_stock_count", { csv: `${HEADER}\nTAPE-48,1` }, bearer(await connect(clerk, clientId)));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("403");
  });

  it("authority at run time: a manager DEMOTED mid-import stops the remaining batches", async () => {
    const mgr = await signUp("CountMgr");
    await addMember(orgA, mgr.userId, "admin");
    await setActiveCompany(mgr, orgA);
    const rows = Array.from({ length: 60 }, () => "BOX-L,111");
    const { sent, importId } = await importAndCapture([HEADER, ...rows].join("\n"), await connect(mgr, clientId));
    expect(await processImportMessage(env, sent[0])).toBe("written");
    await setRole(orgA, mgr.userId, "member");
    expect(await processImportMessage(env, sent[1])).toBe("refused");
    const s = await status(await connect(mgr, clientId), importId);
    expect(s).toMatchObject({ status: "refused", rows_done: 50 });
    expect(s.refused_reason).toContain("no longer a company manager");
  });

  it("authority at run time: a manager REMOVED mid-import stops the import", async () => {
    const mgr = await signUp("CountGone");
    await addMember(orgA, mgr.userId, "admin");
    await setActiveCompany(mgr, orgA);
    const before = await onHand(orgA, "ICE-PACK");
    const { sent, importId } = await importAndCapture(`${HEADER}\nICE-PACK,999`, await connect(mgr, clientId));
    await removeFromCompany(orgA, mgr.userId);
    expect(await processImportMessage(env, sent[0])).toBe("refused");
    expect(await onHand(orgA, "ICE-PACK")).toBe(before);
    // Read back as the owner's view of the import (the starter can't sign in now).
    const { asCompany } = await import("./helpers");
    const row = await asCompany(orgA, async (q) => (await q("select status, refused_reason from stock_imports where org_id = $1 and import_id = $2", [orgA, importId])).rows[0]);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("no longer a member");
  });

  it("tenant isolation: a forged message naming A's import in B's envelope writes nothing", async () => {
    const { sent, importId } = await importAndCapture(`${HEADER}\nTAPE-48,5\nBOX-L,6\nICE-PACK,7`, tokenA);
    const beforeB = await onHand(orgB, "TAPE-48");
    const forged: ImportMessage = { ...sent[0], envelope: { orgId: orgB, userId: rival.userId, requestId: "forged" } };
    expect(await processImportMessage(env, forged)).toBe("invalid");
    expect(await onHand(orgB, "TAPE-48")).toBe(beforeB);
    const peek = await callTool("get_stock_count_status", { import_id: importId }, bearer(tokenB));
    expect(JSON.stringify(peek.body)).not.toContain(orgA);
    expect(peek.body.result.structuredContent.imports).toEqual([]);
    // The real message still works afterwards.
    expect(await processImportMessage(env, sent[0])).toBe("written");
    expect(await onHand(orgA, "TAPE-48")).toBe(5);
  });

  it("the dead-letter consumer marks a message's rows failed, so the import still finishes", async () => {
    const rows = Array.from({ length: 55 }, () => "LABEL-A6,300");
    const { sent, importId } = await importAndCapture([HEADER, ...rows].join("\n"), tokenA);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    await processDeadLetter(env, sent[1]); // batch 2 ran out of retries
    const s = await status(tokenA, importId);
    expect(s).toMatchObject({ status: "finished", rows_done: 50, rows_failed: 5 });
    expect(s.failures[0].reason).toContain("after several retries");
  });

  it("the Worker's queue() handler acks handled messages and retries on a database error", async () => {
    const { sent } = await importAndCapture(`${HEADER}\nTAPE-48,9`, tokenA);
    const ack = vi.fn();
    const retry = vi.fn();
    const msg = (body: unknown) => ({ id: "m1", timestamp: new Date(), body, attempts: 1, ack, retry });
    await worker.queue({ queue: "learn-mcp-step-21-stock-counts", messages: [msg(sent[0])] } as never, env);
    expect(ack).toHaveBeenCalledTimes(1);
    // Simulate Neon being unreachable: no Hyperdrive connection string.
    const broken = { ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: "" } };
    await worker.queue({ queue: "learn-mcp-step-21-stock-counts", messages: [msg(sent[0])] } as never, broken as never);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 10 });
  });
});
