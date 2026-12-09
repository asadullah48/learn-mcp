import { NonRetryableError } from "cloudflare:workflows";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { ApprovalPayload, ConfirmationPayload, PageTotals, ReportParams, RunOutcome } from "./reports";

/**
 * Step 13: the generate_sales_report Workflow.
 *
 * Each `step.do` is a named, saved step: when it finishes, its return value is
 * stored, and if the Worker crashes or is redeployed, the run starts again
 * from the top but every finished step returns its saved value instead of
 * running again. So `run()` must be deterministic: it only combines step
 * results and makes no database calls or random choices outside a step.
 *
 * The step code lives in src/reports.ts and is loaded with import(), for the
 * same bundling reason as src/index.ts (this class is exported from there).
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: RunOutcome }> {
    const r = await import("./reports");
    const p = event.payload;
    // Params come from our own tool, but check them anyway: never trust a shape.
    if (!r.isReportParams(p)) throw new NonRetryableError("Bad report params");

    try {
      // 1. Is this a real run of this company and user, and may they still run it?
      const check = await step.do("check the run", r.STEP_RETRIES, () => r.checkRun(this.env, p));
      if (check !== "ok") return { status: check };

      // Step 14: a report over 12 months asks the user first (the task shows
      // input_required). The run waits here, using no CPU, for the answer
      // that tasks/update sends, and checks it, and the user's membership,
      // when it arrives.
      if (!p.confirmed) {
        await step.do("ask to confirm", r.STEP_RETRIES, () => r.askToConfirm(this.env, p));
        let answer: ConfirmationPayload | null = null;
        try {
          const ev = await step.waitForEvent<ConfirmationPayload>("wait for confirmation", { type: r.CONFIRM_EVENT, timeout: r.CONFIRM_TIMEOUT });
          if (r.isConfirmation(ev.payload)) answer = { userId: ev.payload.userId, accept: ev.payload.accept, requestId: ev.payload.requestId };
        } catch {
          answer = null; // no answer in time
        }
        const go = await step.do("check confirmation", r.STEP_RETRIES, () => r.applyConfirmation(this.env, p, answer));
        if (go !== "go") return { status: "cancelled" };
      }

      // 2. Read the year in pages. Each page is its own saved step, so a crash
      //    on page 7 resumes at page 7, and a failed page is retried alone.
      const pages: PageTotals[] = [];
      let after = "0";
      let cutShort = false;
      for (let n = 1; ; n++) {
        if (n > r.MAX_PAGES) {
          cutShort = true;
          break;
        }
        const page = await step.do(`read orders page ${n}`, r.STEP_RETRIES, () => r.readPage(this.env, p, after, n));
        pages.push(page.totals);
        if (!page.next) break;
        after = page.next;
      }

      // 3. Save the finished report (status: awaiting_approval).
      const report = r.buildReport({ from: p.from, months: p.months }, pages, cutShort);
      await step.do("save report", r.STEP_RETRIES, () => r.saveReport(this.env, p, report));

      // 4. Wait for an admin's approval. The instance sleeps here, using no
      //    CPU, until approve_report sends the event or the timeout passes.
      let approval: ApprovalPayload;
      try {
        const ev = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: r.APPROVAL_EVENT, timeout: r.APPROVAL_TIMEOUT });
        if (!r.isApproval(ev.payload)) throw new NonRetryableError("Bad approval payload");
        approval = { approverUserId: ev.payload.approverUserId, requestId: ev.payload.requestId };
      } catch (err) {
        if (err instanceof NonRetryableError) throw err;
        await step.do("mark expired", r.STEP_RETRIES, () =>
          r.finishRun(this.env, p, "expired", `No admin approved the report within ${r.APPROVAL_TIMEOUT}. Start a new report to try again.`),
        );
        return { status: "expired" };
      }

      // 5. Publish, after re-checking both people's rights in the database NOW.
      const published = await step.do("publish", r.STEP_RETRIES, () => r.publish(this.env, p, approval));
      return { status: published === "refused" ? "refused" : "published" };
    } catch (err) {
      // A step that failed all its retries: record it, so get_report_status can say so.
      await step.do("mark failed", r.STEP_RETRIES, () =>
        r.finishRun(this.env, p, "failed", "The report failed after several retries (a temporary server problem). Start a new report to try again."),
      );
      throw err;
    }
  }
}
