import {expect, test} from "./fixtures/test";
import {loginAsAdmin} from "./helpers/adminAuth";
import {runChatConversation} from "./helpers/aiObservabilityFixtures";
import {ensureLoggedOut} from "./helpers/login";

test.describe("Admin AI sessions", () => {
  let historyId = "";

  // Each attempt creates its own conversation, so retries never share state.
  test.beforeEach(async ({page, request}) => {
    historyId = await runChatConversation({request, turns: 2});
    await ensureLoggedOut(page);
    await loginAsAdmin(page);
    await page.goto("/admin/ai-sessions");
    await page.getByTestId("ai-sessions-screen").waitFor({state: "visible", timeout: 15_000});
  });

  test("admin opens a chat conversation as a session and reads its timeline", async ({page}) => {
    // With only this conversation listed, the one cell reading exactly "2" is its trace count. The
    // row's testID covers the id alone, and a random id often contains a "2".
    await page.getByTestId("ai-sessions-filter-session").fill(historyId);
    await expect(page.getByTestId("ai-sessions-pagination")).toHaveText("1 session");
    const row = page.getByTestId(`ai-sessions-row-${historyId}`);
    await row.waitFor({state: "visible", timeout: 15_000});
    await expect(page.getByTestId("ai-sessions-table").getByText("2", {exact: true})).toBeVisible();

    await row.click();
    await page.getByTestId("ai-session-detail-screen").waitFor({state: "visible"});
    await page.getByTestId("ai-session-detail-header").waitFor({state: "visible"});

    const entries = page.getByTestId(/^ai-session-trace-[0-9a-f]{24}$/);
    await expect(entries).toHaveCount(2);

    const firstId = (await entries.first().getAttribute("data-testid"))?.replace(
      "ai-session-trace-",
      ""
    );
    expect(firstId).toBeTruthy();
    await entries.first().click();
    // Oldest first: the first entry is turn 1, and turn 2 stays collapsed until its entry opens.
    await expect(page.getByText("Session e2e turn 1").first()).toBeVisible();
    await expect(page.getByText("Session e2e turn 2")).toHaveCount(0);
    await entries.nth(1).click();
    await expect(page.getByText("Session e2e turn 2").first()).toBeVisible();
    await page.getByTestId(`ai-session-trace-open-${firstId}`).click();
    await page.getByTestId("ai-trace-detail").waitFor({state: "visible"});

    // The session link on trace detail returns to the same session's timeline.
    await page.getByTestId("ai-trace-detail-session-link").click();
    // The earlier session screen stays mounted (hidden) in the stack, so match visible elements only.
    await page
      .getByTestId("ai-session-detail-screen")
      .locator("visible=true")
      .first()
      .waitFor({state: "visible"});
    await expect(
      page.getByTestId(/^ai-session-trace-[0-9a-f]{24}$/).locator("visible=true")
    ).toHaveCount(2);
  });
});
