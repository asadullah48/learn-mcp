import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool } from "./mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import worker from "../src/worker";
import {
  BATCH_SIZE,
  isImportMessage,
  parseCsv,
  processDeadLetter,
  processImportMessage,
  readImportCsv,
  rowProblem,
  type ImportMessage,
} from "../src/imports";
import sampleCsv from "../samples/orders-import-sample.csv?raw";

// Step 12: bulk imports through Cloudflare Queues. The tests catch what the
// tool sends to the queue, then run the consumer on those exact messages, so
// every case (retries, removal mid-import, dead letters) is deterministic.
const HEADER = "order_date,customer,city,product,quantity";
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

/** Calls bulk_import_orders and returns the messages it put on the queue. */
async function importAndCapture(csv: string, token: string) {
  const sent: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportMessage);
    return undefined as never;
  });
  const res = await callTool("bulk_import_orders", { csv }, bearer(token));
  spy.mockRestore();
  return { res, sent, importId: res.body.result?.structuredContent?.import_id as string };
}

function goodRows(count: number, startDay = 1): string[] {
  return Array.from({ length: count }, (_, i) => `2026-04-${String(((startDay + i) % 28) + 1).padStart(2, "0")},Ali Store,Lahore,Tape,${(i % 5) + 1}`);
}

async function importedOrders(orgId: string, importId: string): Promise<number> {
  const db = await connectAs("owner");
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query("select count(*)::int as n from orders where org_id = $1 and order_ref like $2", [
      orgId,
      `IMP-${importId.slice(0, 8).toUpperCase()}-%`,
    ]);
    await db.query("rollback");
    return rows[0].n;
  } finally {
    await db.end();
  }
}

afterEach(() => vi.restoreAllMocks());

describe("step 12 CSV checks (unit)", () => {
  it("reads quoted fields, doubled quotes and Windows line endings", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
    ]);
  });

  it("refuses a wrong header, an empty file and too many rows, with a clear message", () => {
    expect(() => readImportCsv("date,who\n2026-01-01,x")).toThrow(/first line must be exactly/);
    expect(() => readImportCsv(HEADER + "\n")).toThrow(/no rows/);
    expect(() => readImportCsv([HEADER, ...goodRows(2001)].join("\n"))).toThrow(/limit is 2000/);
  });

  it("finds row problems without a database", () => {
    const rows = readImportCsv([HEADER, "2026-13-45,Ali Store,,Tape,1", "2026-01-02,Ali Store,,Tape,0", "2026-01-03,Ali Store,,Tape,2"].join("\n"));
    expect(rowProblem(rows[0])).toMatch(/not a date/);
    expect(rowProblem(rows[1])).toMatch(/quantity/);
    expect(rowProblem(rows[2])).toBeNull();
  });

  it("the sample CSV in samples/ reads cleanly and has exactly the two bad rows NOTES.md promises", () => {
    const rows = readImportCsv(sampleCsv);
    expect(rows).toHaveLength(12);
    const bad = rows.flatMap((r, i) => (rowProblem(r) ? [i + 1] : []));
    expect(bad).toEqual([9, 12]); // 2026-02-30 and quantity 0; rows 10 and 11 fail later, in the database
  });

  it("drops a queue message with a bad shape or a bad tenant envelope", () => {
    const ok = { envelope: { orgId: "org1", userId: "u1", requestId: "r" }, importId: crypto.randomUUID(), rows: [{ n: 1 }] };
    expect(isImportMessage(ok)).toBe(true);
    expect(isImportMessage({ ...ok, envelope: { ...ok.envelope, orgId: "org:1;drop" } })).toBe(false);
    expect(isImportMessage({ ...ok, importId: "not-a-uuid" })).toBe(false);
    expect(isImportMessage({ ...ok, rows: Array.from({ length: BATCH_SIZE + 1 }, (_, i) => ({ n: i })) })).toBe(false);
  });
});

describe("step 12 import tools (no database needed)", () => {
  let clientId = "";
  let admin: TestUser;
  let adminToken = "";
  beforeAll(async () => {
    clientId = await registerClient();
    admin = await signUp("Importer");
    adminToken = await connect(admin, clientId);
  });

  it("a member can't start a bulk import (403)", async () => {
    const member = await signUp("Clerk");
    await addMember(await companyOf(admin.userId), member.userId, "member");
    await setActiveCompany(member, await companyOf(admin.userId));
    const { res, sent } = await importAndCapture([HEADER, ...goodRows(1)].join("\n"), await connect(member, clientId));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("403");
    expect(sent).toHaveLength(0);
  });

  it("a wrong header is refused before anything is queued", async () => {
    const { res, sent } = await importAndCapture("when,who,what\n2026-01-01,x,y", adminToken);
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("first line must be exactly");
    expect(sent).toHaveLength(0);
  });

  it("lists the import tools with the right annotations", async () => {
    const { body } = await (await import("./mcp-client")).mcp("tools/list", {}, bearer(adminToken));
    const bulk = body.result.tools.find((t: { name: string }) => t.name === "bulk_import_orders");
    const status = body.result.tools.find((t: { name: string }) => t.name === "get_import_status");
    expect(bulk.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(status.annotations.readOnlyHint).toBe(true);
    expect(Object.keys(bulk.inputSchema.properties)).toEqual(["csv"]);
  });
});

describe.skipIf(!hasTestDb)("step 12 imports through the queue (with the test database)", () => {
  let clientId = "";
  let ali: TestUser, bea: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";

  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("Ali");
    bea = await signUp("Bea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);
    await insertFixture(orgA);
    await insertFixture(orgB);
    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);
  });

  it("imports good rows, reports bad rows with reasons, and finishes", async () => {
    const csv = [
      HEADER,
      ...goodRows(55), // rows 1-55: two batches
      "2026-04-30,Nobody Traders,,Tape,1", // row 56: unknown customer
      "2026-04-31,Ali Store,Lahore,Tape,1", // row 57: bad date
      '2026-04-15,"Ali Store",Lahore,Mystery Box,2', // row 58: unknown product
    ].join("\n");
    const { res, sent, importId } = await importAndCapture(csv, tokenA);
    expect(res.body.result.isError).toBeFalsy();
    expect(res.body.result.structuredContent).toMatchObject({ rows: 58, batches: 2 });
    expect(sent).toHaveLength(2);
    // Every message carries the tenant envelope from the token.
    for (const m of sent) expect(m.envelope).toMatchObject({ orgId: orgA, userId: ali.userId });

    const running = await callTool("get_import_status", { import_id: importId }, bearer(tokenA));
    expect(running.body.result.structuredContent.imports[0]).toMatchObject({ status: "running", rows_done: 0, finished: false });

    for (const m of sent) expect(await processImportMessage(env, m)).toBe("written");

    const done = await callTool("get_import_status", { import_id: importId }, bearer(tokenA));
    const status = done.body.result.structuredContent.imports[0];
    expect(status).toMatchObject({ status: "finished", finished: true, total_rows: 58, rows_done: 55, rows_failed: 3 });
    expect(status.failures.map((f: { row: number }) => f.row)).toEqual([56, 57, 58]);
    expect(status.failures[0].reason).toContain("No customer named");
    expect(status.failures[1].reason).toContain("not a date");
    expect(status.failures[2].reason).toContain("No product named");
    expect(await importedOrders(orgA, importId)).toBe(55);
  });

  it("a message delivered twice (a retry) creates no duplicate orders", async () => {
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(10)].join("\n"), tokenA);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    expect(await importedOrders(orgA, importId)).toBe(10);
    // Delivered again: the import is finished, and even if it weren't, the
    // import_rows key would skip every row.
    await processImportMessage(env, sent[0]);
    expect(await importedOrders(orgA, importId)).toBe(10);
  });

  it("a half-done message retried after a crash writes only the missing rows", async () => {
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(4)].join("\n"), tokenA);
    const firstTwo = { ...sent[0], rows: sent[0].rows.slice(0, 2) };
    await processImportMessage(env, firstTwo); // as if the Worker stopped after two rows
    await processImportMessage(env, sent[0]); // the full message comes back
    expect(await importedOrders(orgA, importId)).toBe(4);
    const status = (await callTool("get_import_status", { import_id: importId }, bearer(tokenA))).body.result.structuredContent.imports[0];
    expect(status).toMatchObject({ status: "finished", rows_done: 4, rows_failed: 0 });
  });

  it("authority at run time: a user REMOVED mid-import has the remaining batches refused", async () => {
    const boss = await signUp("Boss");
    const org = await companyOf(boss.userId);
    await insertFixture(org);
    const temp = await signUp("TempAdmin");
    await addMember(org, temp.userId, "admin");
    await setActiveCompany(temp, org);
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(120)].join("\n"), await connect(temp, clientId));
    expect(sent).toHaveLength(3);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    // The admin is removed while batches 2 and 3 wait in the queue.
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(temp.userId, org).run();
    expect(await processImportMessage(env, sent[1])).toBe("refused");
    expect(await processImportMessage(env, sent[2])).toBe("skipped");
    expect(await importedOrders(org, importId)).toBe(50);
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [org]);
      const { rows } = await db.query("select status, refused_reason from imports where org_id = $1 and import_id = $2", [org, importId]);
      expect(rows[0].status).toBe("refused");
      expect(rows[0].refused_reason).toContain("no longer a member");
      await db.query("rollback");
    } finally {
      await db.end();
    }
  });

  it("authority at run time: an admin DEMOTED mid-import has the remaining batches refused", async () => {
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(60)].join("\n"), tokenA);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(ali.userId, orgA).run();
    try {
      expect(await processImportMessage(env, sent[1])).toBe("refused");
      expect(await importedOrders(orgA, importId)).toBe(50);
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'owner' WHERE "userId" = ? AND "organizationId" = ?`).bind(ali.userId, orgA).run();
    }
    const status = (await callTool("get_import_status", { import_id: importId }, bearer(tokenA))).body.result.structuredContent.imports[0];
    expect(status.status).toBe("refused");
    expect(status.refused_reason).toContain("no longer a company admin");
  });

  it("tenant isolation: a message can't write into another company, and B can't see A's import", async () => {
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(3)].join("\n"), tokenA);
    // A forged message: A's import id inside B's envelope.
    const forged: ImportMessage = { ...sent[0], envelope: { orgId: orgB, userId: bea.userId, requestId: "forged" } };
    expect(await processImportMessage(env, forged)).toBe("invalid");
    expect(await importedOrders(orgA, importId)).toBe(0);
    expect(await importedOrders(orgB, importId)).toBe(0);
    // A's envelope but another user's id: also refused.
    expect(await processImportMessage(env, { ...sent[0], envelope: { ...sent[0].envelope, userId: bea.userId } })).toBe("invalid");
    expect(await importedOrders(orgA, importId)).toBe(0);
    // B asks for A's import by id: not found.
    const peek = await callTool("get_import_status", { import_id: importId }, bearer(tokenB));
    expect(peek.body.result.isError).toBe(true);
    expect(text(peek.body)).not.toContain(orgA);
    // The real message still works afterwards.
    expect(await processImportMessage(env, sent[0])).toBe("written");
    expect(await importedOrders(orgA, importId)).toBe(3);
  });

  it("the dead-letter consumer marks a message's rows failed, so the import still finishes", async () => {
    const { sent, importId } = await importAndCapture([HEADER, ...goodRows(55)].join("\n"), tokenA);
    expect(await processImportMessage(env, sent[0])).toBe("written");
    await processDeadLetter(env, sent[1]); // batch 2 ran out of retries
    const status = (await callTool("get_import_status", { import_id: importId }, bearer(tokenA))).body.result.structuredContent.imports[0];
    expect(status).toMatchObject({ status: "finished", rows_done: 50, rows_failed: 5 });
    expect(status.failures[0].reason).toContain("after several retries");
  });

  it("the Worker's queue() handler acks handled messages and retries on a database error", async () => {
    const { sent } = await importAndCapture([HEADER, ...goodRows(2)].join("\n"), tokenA);
    const ack = vi.fn();
    const retry = vi.fn();
    const msg = (body: unknown) => ({ id: "m1", timestamp: new Date(), body, attempts: 1, ack, retry });
    await worker.queue({ queue: "learn-mcp-step-13-order-imports", messages: [msg(sent[0])] } as never, env);
    expect(ack).toHaveBeenCalledTimes(1);
    // Simulate Neon being unreachable: no Hyperdrive connection string.
    const broken = { ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: "" } };
    await worker.queue({ queue: "learn-mcp-step-13-order-imports", messages: [msg(sent[0])] } as never, broken as never);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 10 });
  });
});
