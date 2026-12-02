/**
 * Two tabs of one signed-in browser share one IndexedDB record but each hold their own
 * in-memory store; the tab that saves last overwrites the other's queued writes.
 * Plan: docs/plans/2026-11-13-syncdb-cross-tab-safety.md (E1). Committed as an expected
 * failure (T1); T4 removes `test.fail()` once the persister merges before writing.
 * Uses a dedicated user and two pages in ONE context (not openSecondSession, whose
 * separate context would not share IndexedDB).
 */
import {expect, test} from "./fixtures/test";
import {SYNCDB_CROSS_TAB_USER} from "./fixtures/testUsers";
import {loginAs} from "./helpers/login";
import {
  allowSyncDbNoise,
  CONVERGE_TIMEOUT,
  goSyncOffline,
  installOfflineControl,
  openSecondTab,
  openSyncTodos,
  readSyncDbBlobLength,
  reloadWithSyncSocketBlocked,
  SYNCDB_TEST_TIMEOUT,
  todoItemByTitle,
} from "./helpers/syncdbSuite";
import {clearTodosAs, createTodoAs} from "./helpers/todosApi";

const USER = SYNCDB_CROSS_TAB_USER;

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
    test.fail();
    const tabTwo = await openSecondTab(page);
    await expect(todoItemByTitle(page, "Pre-synced sentinel")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await expect(todoItemByTitle(tabTwo, "Pre-synced sentinel")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });
    await goSyncOffline(page);
    await goSyncOffline(tabTwo);

    // Queue in a tab, then wait until the shared IndexedDB record has been rewritten.
    const queueOffline = async (tab: typeof page, title: string): Promise<void> => {
      const before = await readSyncDbBlobLength(tab);
      await tab.getByTestId("todos-title-input").fill(title);
      await tab.getByTestId("todos-create-button").click();
      await expect(todoItemByTitle(tab, title)).toBeVisible();
      await expect(tab.getByTestId("sync-queued-count")).toContainText("1");
      await expect
        .poll(() => readSyncDbBlobLength(tab), {timeout: CONVERGE_TIMEOUT})
        .not.toBe(before);
    };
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
  });
});
