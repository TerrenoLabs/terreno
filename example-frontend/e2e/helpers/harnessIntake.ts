import path from "node:path";
import type {APIRequestContext, Page, TestInfo} from "@playwright/test";
import {expect} from "@playwright/test";
import {DateTime} from "luxon";
import {type Db, MongoClient} from "mongodb";
import {getAdminToken} from "./adminAuth";

export const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const MONGO_URI = process.env.MONGO_URI ?? "mongodb://127.0.0.1/terreno-e2e";

export interface ApprovalRow {
  _id: string;
  id?: string;
  taskId: string;
  title: string;
}

/** Saves a screenshot to `HARNESS_E2E_ARTIFACTS_DIR` when set, else the test output dir. */
export const captureHarness = async (
  page: Page,
  testInfo: TestInfo,
  name: string
): Promise<void> => {
  const dir = process.env.HARNESS_E2E_ARTIFACTS_DIR;
  const file = dir ? path.join(dir, `${name}.png`) : testInfo.outputPath(`${name}.png`);
  await page.screenshot({fullPage: true, path: file});
};

export const withDb = async <T>(use: (db: Db) => Promise<T>): Promise<T> => {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    return await use(client.db());
  } finally {
    await client.close();
  }
};

/** A synthetic chart in the fake EHR, unique to this run (e2e runs do not `bun run seed`). */
export const insertChart = async (patientId: string, name: string): Promise<void> => {
  const now = DateTime.now().toJSDate();
  await withDb((db) =>
    db.collection("fakepatientcharts").insertOne({
      allergies: ["Penicillin (hives)"],
      created: now,
      dateOfBirth: "1958-04-12",
      deleted: false,
      history: "Two weeks of exertional dyspnea.",
      medications: ["Lisinopril 20 mg daily"],
      name,
      patientId,
      problems: ["Hypertension", "Type 2 diabetes"],
      updated: now,
    })
  );
};

/** Start a run through the `startClinicalIntake` admin script and wait for its sign-off. */
export const startIntake = async (
  request: APIRequestContext,
  {name, patientId}: {name: string; patientId: string}
): Promise<ApprovalRow> => {
  const headers = {authorization: `Bearer ${await getAdminToken(request)}`};
  const run = await request.post(`${API_URL}/admin/scripts/startClinicalIntake/run?wetRun=true`, {
    data: {patientId, requestId: `e2e-${patientId}`},
    headers,
  });
  expect(run.ok(), await run.text()).toBe(true);

  let mine: ApprovalRow | undefined;
  await expect
    .poll(
      async () => {
        const res = await request.get(`${API_URL}/harness/approvals?limit=100`, {headers});
        const body = (await res.json()) as {data?: ApprovalRow[]};
        mine = (body.data ?? []).find((approval) => approval.title.endsWith(name));
        return Boolean(mine);
      },
      {timeout: 60_000}
    )
    .toBe(true);
  if (!mine) {
    throw new Error("approval not found");
  }
  return mine;
};
