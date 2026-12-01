import {DateTime} from "luxon";
import {ObjectId} from "mongodb";
import {expect, test} from "./fixtures/test";
import {loginAsAdmin} from "./helpers/adminAuth";
import {captureHarness, insertChart, startIntake, withDb} from "./helpers/harnessIntake";

interface TaskRow {
  outcome?: {result?: {noteId?: string; status?: string}};
  status: string;
  traceId: unknown;
}

const readTask = (taskId: string): Promise<TaskRow | null> =>
  withDb((db) =>
    db.collection<TaskRow>("harnesstasks").findOne({_id: new ObjectId(taskId) as never})
  );

const waitForStatus = async (taskId: string, status: string): Promise<TaskRow> => {
  await expect.poll(async () => (await readTask(taskId))?.status, {timeout: 60_000}).toBe(status);
  const task = await readTask(taskId);
  if (!task) {
    throw new Error(`task ${taskId} not found`);
  }
  return task;
};

/**
 * Simulates a server that died while filing the note: the sign-off is decided and the task
 * is `running` in its `write` phase (`replay: "never"`) under a lease that already expired.
 * The live runner's recovery then parks it `interrupted`, exactly as after a real crash.
 */
const crashDuringWrite = async ({
  approvalId,
  taskId,
}: {
  approvalId: string;
  taskId: string;
}): Promise<void> => {
  const now = DateTime.now();
  await withDb(async (db) => {
    await db
      .collection("harnessapprovals")
      .updateOne(
        {_id: new ObjectId(approvalId)},
        {$set: {decidedAt: now.toJSDate(), status: "approved", updated: now.toJSDate()}}
      );
    await db.collection("harnesstasks").updateOne(
      {_id: new ObjectId(taskId)},
      {
        $set: {
          lease: {
            acquiredAt: now.minus({minutes: 2}).toJSDate(),
            expiresAt: now.minus({minutes: 1}).toJSDate(),
            owner: "e2e-crashed-owner",
            token: `e2e-dead-${taskId}`,
          },
          phase: "write",
          status: "running",
          updated: now.toJSDate(),
        },
        $unset: {runAt: 1, waiting: 1, waits: 1},
      }
    );
  });
};

test.describe("Harness runs admin screen", () => {
  test("admin resolves an interrupted EHR write with retry and the note is filed once", async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(180_000);
    const stamp = DateTime.now().toMillis();
    const patientId = `e2e-runs-${stamp}`;
    const name = `E2E Runs Patient ${stamp}`;
    await insertChart(patientId, name);
    const approval = await startIntake(request, {name, patientId});
    const {taskId} = approval;
    await crashDuringWrite({approvalId: approval.id ?? approval._id, taskId});
    await waitForStatus(taskId, "interrupted");

    await loginAsAdmin(page);
    await page.goto("/admin/harness-runs");
    await expect(page.getByTestId("harness-runs")).toBeVisible({timeout: 30_000});
    const row = page.getByTestId(`harness-runs-row-${taskId}-clickable`);
    await expect(row).toBeVisible({timeout: 30_000});
    await expect(row).toContainText("clinic.intakeSummary@1");
    await expect(page.getByTestId(`harness-runs-status-${taskId}`)).toContainText("interrupted");
    await row.click();

    const detail = page.getByTestId("harness-runs-detail");
    await expect(detail).toBeVisible();
    await expect(page.getByTestId("harness-runs-trace-link")).toBeVisible();
    await expect(page.getByTestId("harness-runs-resolve-submit")).toBeVisible();

    // The reason is required before anything is sent.
    await page.getByTestId("harness-runs-resolve-submit").click();
    await expect(page.getByTestId("harness-runs-reason-error")).toBeVisible();
    expect((await readTask(taskId))?.status).toBe("interrupted");

    await page.getByTestId("harness-runs-reason-input").fill("EHR confirmed no note was filed");
    await captureHarness(page, testInfo, "harness-runs-interrupted-detail");
    await page.getByTestId("harness-runs-resolve-submit").click();

    const done = await waitForStatus(taskId, "completed");
    expect(done.outcome?.result?.status).toBe("filed");
    const notes = await withDb((db) =>
      db
        .collection("fakeclinicalnotes")
        .find({idempotencyKey: `note-${taskId}`})
        .toArray()
    );
    expect(notes).toHaveLength(1);
    expect(String(notes[0]._id)).toBe(done.outcome?.result?.noteId);

    await page.getByTestId("harness-runs-refresh").click();
    await expect(page.getByTestId(`harness-runs-status-${taskId}`)).toContainText("completed", {
      timeout: 30_000,
    });
    await captureHarness(page, testInfo, "harness-runs-resolved");

    await page.getByTestId("harness-runs-trace-link").click();
    await expect(page).toHaveURL(new RegExp(`ai-trace-detail\\?id=${String(done.traceId)}`));
    await expect(page.getByTestId("ai-trace-detail")).toBeVisible({timeout: 30_000});
    await captureHarness(page, testInfo, "harness-runs-trace");
  });
});
