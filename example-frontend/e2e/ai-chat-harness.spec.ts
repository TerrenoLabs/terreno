import type {Page} from "@playwright/test";

import {expect, test} from "./fixtures/test";
import {AI_HARNESS_USER, SECOND_USER} from "./fixtures/testUsers";
import {loginAs} from "./helpers/login";
import {clearTodosAs, createTodoAs} from "./helpers/todosApi";

/**
 * Chat on the durable engine, unmocked: the e2e backend runs with CHAT_DEMO_MODEL=true, a
 * deterministic chat model. Its script, by prompt:
 * - any prompt: "Hello from the demo model."
 * - mentions "todos": calls the todoStats tool, then "Your todo stats are ready."
 * - mentions "choose": asks a choice question (buttons); after an answer, replies.
 * - mentions "slow": streams "Thinking" then holds about 4 s before replying, unless stopped.
 */
const HELLO = "Hello from the demo model.";
// The markdown renderer turns the three dots into an ellipsis character.
const SLOW_REPLY = /Thinking(\.\.\.|…) done thinking\./;

test.describe("AI chat on the durable engine", () => {
  test.beforeEach(async ({page, consoleGuard}) => {
    consoleGuard.allow("Failed to load resource");
    consoleGuard.allow("[syncdb]");
    consoleGuard.allow("[sync]");
    await clearTodosAs(AI_HARNESS_USER);
    await loginAs(page, AI_HARNESS_USER);
    await page.goto("/ai");
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
  });

  // The example chat renders replies as blocks, which shows a spinner (not the partial text)
  // until the reply is whole, so a reply in flight is told by the Send button turning to Queue.
  const expectReplyInFlight = async (page: Page): Promise<void> => {
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Queue");
  };

  const send = async (page: Page, text: string): Promise<void> => {
    await page.getByTestId("gpt-input").fill(text);
    await page.getByTestId("gpt-submit").click();
  };

  test("user chats on the durable engine", async ({page}) => {
    await send(page, "Say hello");
    await expect(page.getByText(HELLO)).toBeVisible();
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");

    // A rating on the saved reply sticks (message 0 is the user row, 1 the reply).
    await page.getByTestId("gpt-rate-up-1").waitFor({state: "visible"});
    const rated = page.waitForResponse(
      (response) =>
        /\/gpt\/histories\//.test(response.url()) && response.request().method() === "PATCH"
    );
    await page.getByTestId("gpt-rate-up-1").click();
    expect((await rated).ok()).toBe(true);
  });

  test("tool call lists only the signed-in user's todos", async ({page}) => {
    await createTodoAs(AI_HARNESS_USER, "Harness todo one");
    await createTodoAs(AI_HARNESS_USER, "Harness todo two");
    await createTodoAs(SECOND_USER, "Someone else's todo");

    await send(page, "How many todos do I have?");
    // The tool counts only this user's todos: 2, not the 3 that exist across both users.
    await expect(page.getByText("Your todo stats are ready. You have 2 todos.")).toBeVisible();
    await expect(page.getByText("You have 3 todos.")).toHaveCount(0);
    await clearTodosAs(SECOND_USER);
  });

  test("user answers a choice ask and the reply continues", async ({page}) => {
    await send(page, "Please choose a plan");
    const button = page
      .locator('[data-testid^="gpt-ask-"][data-testid*="-button-option:"]')
      .first();
    await button.waitFor({state: "visible"});
    await button.click();
    await expect(page.locator('[data-testid^="gpt-ask-"][data-testid$="-summary"]')).toContainText(
      "You chose"
    );
    await expect(page.getByText(HELLO)).toBeVisible();
  });

  test("queued message sends after the reply", async ({page}) => {
    await send(page, "Write something slow");
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Queue");
    await send(page, "and then say hello");
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("and then say hello");

    await expect(page.getByText(HELLO)).toBeVisible({timeout: 20_000});
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
  });

  test("Send now stops the reply and starts the new turn", async ({page}) => {
    await send(page, "Write something slow");
    await expectReplyInFlight(page);
    await page.getByTestId("gpt-input").fill("Say hello");
    await page.getByTestId("gpt-send-now").click();

    await expect(page.locator('[data-testid^="gpt-message-stopped-"]').first()).toHaveText(
      "Stopped"
    );
    await expect(page.getByText(HELLO)).toBeVisible();
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
  });

  test("reply continues after a dropped connection", async ({context, page}) => {
    await send(page, "Write something slow");
    await expectReplyInFlight(page);

    // Cut the live stream and wait for the client's authenticated resume request, which is
    // what proves it reconnected instead of the original stream simply finishing.
    const resumed = page.waitForRequest(
      (request) =>
        /\/gpt\/histories\/[0-9a-f]{24}\/stream/.test(request.url()) && request.method() === "GET"
    );
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await context.setOffline(false);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
    await resumed;

    // The same reply finishes, once: no second copy of the text and no stopped or error row.
    await expect(page.getByText(SLOW_REPLY)).toBeVisible({timeout: 30_000});
    await expect(page.getByText(SLOW_REPLY)).toHaveCount(1);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
  });

  test("two browsers see the same chat", async ({browser, page}) => {
    // A second browser, signed in as the same user, is open before the reply starts: logging
    // in takes longer than the slow reply's hold.
    const secondContext = await browser.newContext();
    try {
      const second = await secondContext.newPage();
      await loginAs(second, AI_HARNESS_USER);
      await second.goto("/ai");
      await second.getByTestId("gpt-input").waitFor({state: "visible"});

      await send(page, "Write something slow");
      await expectReplyInFlight(page);
      const chatTestId = await page
        .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
        .first()
        .getAttribute("data-testid");
      expect(chatTestId).toBeTruthy();

      await second.getByTestId(chatTestId as string).click();
      await expectReplyInFlight(second);

      await expect(second.getByText(SLOW_REPLY)).toBeVisible({timeout: 30_000});
      await expect(page.getByText(SLOW_REPLY)).toBeVisible({timeout: 30_000});
      await expect(second.getByText(SLOW_REPLY)).toHaveCount(1);
      await expect(page.getByText(SLOW_REPLY)).toHaveCount(1);
    } finally {
      await secondContext.close();
    }
  });
});
