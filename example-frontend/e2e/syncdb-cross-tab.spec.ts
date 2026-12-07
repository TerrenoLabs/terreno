/**
 * Two tabs of one signed-in browser share one IndexedDB record but each hold their own
 * in-memory store; the tab that saves last overwrites the other's queued writes.
 * Plan: docs/plans/2026-11-13-syncdb-cross-tab-safety.md (E1). Committed as an expected
 * failure (T1); T4 removed `test.fail()` now that the persister merges before writing.
 * Uses a dedicated user and two pages in ONE context (not openSecondSession, whose
 * separate context would not share IndexedDB).
 */
import type {Page} from "@playwright/test";
import {expect, test} from "./fixtures/test";
import {SYNCDB_CROSS_TAB_USER} from "./fixtures/testUsers";
import {loginAs} from "./helpers/login";
import {
  allowSyncDbNoise,
  CONVERGE_TIMEOUT,
  goSyncOffline,
  goSyncOnline,
  installOfflineControl,
  openSecondTab,
  openSyncTodos,
  reloadWithSyncSocketBlocked,
  SYNCDB_TEST_TIMEOUT,
  settleSyncDbSave,
  todoItemByTitle,
} from "./helpers/syncdbSuite";
import {clearTodosAs, createTodoAs, listTodosAs} from "./helpers/todosApi";

const USER = SYNCDB_CROSS_TAB_USER;

// Queue in a tab, then wait until that tab's own save is on disk. Waiting for the blob to
// change is not enough: the other tab's save changes it too, while this one is still pending.
const queueOffline = async (
  tab: Page,
  title: string,
  expectedQueued: string = "1"
): Promise<void> => {
  await tab.getByTestId("todos-title-input").fill(title);
  await tab.getByTestId("todos-create-button").click();
  await expect(todoItemByTitle(tab, title)).toBeVisible();
  await expect(tab.getByTestId("sync-queued-count")).toContainText(expectedQueued);
  await settleSyncDbSave(tab);
};

const countByTitle = async (title: string): Promise<number> =>
  (await listTodosAs(USER)).filter((todo) => todo.title === title).length;

test.describe.configure({timeout: SYNCDB_TEST_TIMEOUT});

test.describe("SyncDB two tabs of one browser", () => {
  test.beforeEach(async ({page, consoleGuard}) => {
    allowSyncDbNoise(consoleGuard);
    await clearTodosAs(USER);
    await createTodoAs(USER, "Pre-synced sentinel");
    await installOfflineControl(page);
    await loginAs(page, USER);
    await openSyncTodos(page);
  });

  test("both tabs' offline todos survive tab 1 closing and tab 2 reloading", async ({page}) => {
    const tabTwo = await openSecondTab(page);
    await expect(todoItemByTitle(page, "Pre-synced sentinel")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await expect(todoItemByTitle(tabTwo, "Pre-synced sentinel")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await goSyncOffline(page);
    await goSyncOffline(tabTwo);

    await queueOffline(page, "Tab one offline");
    await queueOffline(tabTwo, "Tab two offline");

    await page.close();
    await reloadWithSyncSocketBlocked(tabTwo);

    await expect(todoItemByTitle(tabTwo, "Tab one offline")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await expect(todoItemByTitle(tabTwo, "Tab two offline")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await expect(tabTwo.getByTestId("sync-queued-count")).toContainText("2");

    await goSyncOnline(tabTwo);
    await tabTwo
      .getByTestId("sync-queued-count")
      .waitFor({state: "hidden", timeout: CONVERGE_TIMEOUT});
    await expect.poll(() => countByTitle("Tab one offline"), {timeout: CONVERGE_TIMEOUT}).toBe(1);
    await expect.poll(() => countByTitle("Tab two offline"), {timeout: CONVERGE_TIMEOUT}).toBe(1);
  });

  test("a write merged from another tab is sent once, not duplicated", async ({page}) => {
    const tabTwo = await openSecondTab(page);
    await expect(todoItemByTitle(tabTwo, "Pre-synced sentinel")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await goSyncOffline(page);
    await goSyncOffline(tabTwo);

    await queueOffline(page, "Dup check");
    // Tab two's save merges tab one's queued write, so it holds both.
    await queueOffline(tabTwo, "Dup partner", "2");

    await goSyncOnline(page);
    await goSyncOnline(tabTwo);
    await page
      .getByTestId("sync-queued-count")
      .waitFor({state: "hidden", timeout: CONVERGE_TIMEOUT});
    await tabTwo
      .getByTestId("sync-queued-count")
      .waitFor({state: "hidden", timeout: CONVERGE_TIMEOUT});
    await expect.poll(() => countByTitle("Dup check"), {timeout: CONVERGE_TIMEOUT}).toBe(1);
    await expect.poll(() => countByTitle("Dup partner"), {timeout: CONVERGE_TIMEOUT}).toBe(1);
  });
});
