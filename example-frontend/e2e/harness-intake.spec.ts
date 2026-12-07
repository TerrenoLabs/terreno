import type {Page, TestInfo} from "@playwright/test";
import {DateTime} from "luxon";
import {ObjectId} from "mongodb";
import {expect, test} from "./fixtures/test";
import {getAdminToken, loginAsAdmin} from "./helpers/adminAuth";
import {API_URL, captureHarness, insertChart, startIntake, withDb} from "./helpers/harnessIntake";

interface SpanNode {
  children: SpanNode[];
  id: string;
  kind: string;
  name: string;
  output?: Record<string, unknown>;
  status: string;
}

/** Saves a screenshot named `harness-intake-<name>.png`. */
const capture = (page: Page, testInfo: TestInfo, name: string): Promise<void> =>
  captureHarness(page, testInfo, `harness-intake-${name}`);

/** The task row once the runner finished the `write` phase. */
const waitForFiled = async (
  taskId: string
): Promise<{result: {noteId?: string; status: string}; traceId: string}> => {
  let found: {result: {noteId?: string; status: string}; traceId: string} | undefined;
  await expect
    .poll(
      async () => {
        const task = await withDb((db) =>
          db.collection("harnesstasks").findOne({_id: new ObjectId(taskId)})
        );
        if (task?.status === "completed") {
          found = {result: task.outcome?.result, traceId: String(task.traceId)};
        }
        return task?.status;
      },
      {timeout: 60_000}
    )
    .toBe("completed");
  if (!found) {
    throw new Error("task did not complete");
  }
  return found;
};

const flatten = (nodes: SpanNode[], parent?: string): Array<SpanNode & {parent?: string}> =>
  nodes.flatMap((node) => [{...node, parent}, ...flatten(node.children, node.name)]);

test.describe("Clinical intake tracer", () => {
  test("approves the summary in the inbox, files one note, and shows the span tree", async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(180_000);
    const stamp = DateTime.now().toMillis();
    const patientId = `e2e-${stamp}`;
    const name = `E2E Patient ${stamp}`;
    await insertChart(patientId, name);
    const approval = await startIntake(request, {name, patientId});
    const approvalId = approval.id ?? approval._id;

    await loginAsAdmin(page);
    await page.goto("/admin/harness-approvals");
    const row = page.getByTestId(`harness-approval-row-${approvalId}-clickable`);
    await expect(row).toBeVisible({timeout: 30_000});
    await expect(row).toContainText("clinic.intakeSummary@1");
    await row.click();
    await expect(page.getByTestId("harness-approval-detail")).toBeVisible();
    await expect(page.getByText(`Sign off intake summary for ${name}`).first()).toBeVisible();
    await expect(page.getByTestId("harness-approval-payload")).toContainText(
      "[Demo model: no LLM was called]"
    );
    await capture(page, testInfo, "inbox-detail");
    await page.getByTestId("harness-approval-approve").click();
    await expect(page.getByTestId("harness-approvals-notice")).toContainText("Approved");

    const {result, traceId} = await waitForFiled(approval.taskId);
    expect(result.status).toBe("filed");
    const notes = await withDb((db) =>
      db
        .collection("fakeclinicalnotes")
        .find({idempotencyKey: `note-${approval.taskId}`})
        .toArray()
    );
    expect(notes).toHaveLength(1);
    expect(String(notes[0]._id)).toBe(result.noteId);

    // The span tree, through the observability trace API the admin Traces screen reads.
    const headers = {authorization: `Bearer ${await getAdminToken(request)}`};
    const traceRes = await request.get(`${API_URL}/ai/observability/traces/${traceId}`, {headers});
    expect(traceRes.ok(), await traceRes.text()).toBe(true);
    const trace = (await traceRes.json()) as {data: {name: string; spans: SpanNode[]}};
    expect(trace.data.name).toBe("clinic.intakeSummary@1");
    const spans = flatten(trace.data.spans);
    const named = (spanName: string) => spans.filter((span) => span.name === spanName);
    expect(spans[0]).toMatchObject({kind: "CHAIN", name: "clinic.intakeSummary@1"});
    for (const phase of ["fetch", "summarize", "review", "write"]) {
      expect(named(phase).length, phase).toBeGreaterThan(0);
      expect(named(phase).every((span) => span.kind === "CHAIN")).toBe(true);
    }
    const agent = named("clinic.summarizer");
    expect(agent).toEqual([expect.objectContaining({kind: "AGENT", status: "ok"})]);
    expect(named("demo/clinic-summarizer-demo")).toEqual([
      expect.objectContaining({kind: "LLM", parent: "clinic.summarizer"}),
    ]);
    const decision = named("approval:clinician-signoff");
    expect(decision).toEqual([
      expect.objectContaining({
        kind: "CHAIN",
        output: expect.objectContaining({decision: "approved"}),
      }),
    ]);

    await page.goto(`/admin/ai-trace-detail?id=${traceId}`);
    await expect(page.getByTestId("ai-trace-detail")).toBeVisible({timeout: 30_000});
    await expect(page.getByTestId(`ai-trace-span-${agent[0].id}-clickable`)).toBeVisible();
    await expect(page.getByTestId(`ai-trace-span-${decision[0].id}-clickable`)).toBeVisible();
    await capture(page, testInfo, "trace-waterfall");
  });
});
