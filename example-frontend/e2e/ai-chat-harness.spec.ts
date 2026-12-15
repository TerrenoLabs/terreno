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
 * - mentions "slow": streams "Writing slowly: one, two, three, four, done." in six chunks about
 *   1 s apart, unless stopped.
 */
const HELLO = "Hello from the demo model.";
// The markdown renderer turns the three dots into an ellipsis character.
const SLOW_REPLY = "Writing slowly: one, two, three, four, done.";
const SLOW_REPLY_START = "Writing slowly:";
// Only the finished slow reply holds its last chunk.
const SLOW_REPLY_END = "done.";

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

  // A reply in flight turns the Send button to Queue.
  const expectReplyInFlight = async (page: Page): Promise<void> => {
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Queue");
  };

  // The live reply: the last assistant row, which renders as a block document.
  const replyOf = (page: Page) => page.locator('[data-testid^="gpt-blocks-"]').last();

  // Every assistant row on screen, in transcript order; an empty reply renders no row.
  const assistantRowsOf = (page: Page) => page.locator('[data-testid^="gpt-message-assistant-"]');

  // Every user and assistant row on screen, in transcript order.
  const transcriptRowsOf = (page: Page) =>
    page.locator('[data-testid^="gpt-message-user-"], [data-testid^="gpt-message-assistant-"]');

  /**
   * Records, in the page, the order in which the slow reply first shows in full and the hello
   * reply first shows, so a test can prove which finished first however fast the next turn is.
   */
  const recordReplyOrder = async (page: Page): Promise<void> => {
    await page.evaluate(
      ({hello, slow}) => {
        const order: string[] = [];
        (window as unknown as {__replyOrder: string[]}).__replyOrder = order;
        const check = (): void => {
          const texts = Array.from(
            document.querySelectorAll('[data-testid^="gpt-message-assistant-"]'),
            (row) => row.textContent ?? ""
          );
          if (!order.includes("slow") && texts.some((text) => text.includes(slow))) {
            order.push("slow");
          }
          if (!order.includes("hello") && texts.some((text) => text.includes(hello))) {
            order.push("hello");
          }
        };
        new MutationObserver(check).observe(document.body, {
          characterData: true,
          childList: true,
          subtree: true,
        });
        check();
      },
      {hello: HELLO, slow: SLOW_REPLY}
    );
  };

  // The slow reply part-written: its start is on screen, its last chunk is not, and the reply is
  // still in flight.
  const expectPartialSlowReply = async (page: Page): Promise<void> => {
    await expect(replyOf(page)).toContainText(SLOW_REPLY_START);
    await expect(replyOf(page)).not.toContainText(SLOW_REPLY_END);
    await expectReplyInFlight(page);
  };

  /**
   * Lets the test cut the live chat stream mid-reply. Going offline does not end a response
   * Chromium is already reading, so the page wraps `/gpt/prompt` responses and fails the open one
   * with a network error on `window.__cutChatStream()`, as a dropped connection does.
   */
  const installStreamCutter = async (page: Page): Promise<void> => {
    await page.addInitScript(() => {
      const holder = window as unknown as {__cutChatStream?: () => void};
      const originalFetch = window.fetch.bind(window);
      const cuttableFetch = async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1]
      ): Promise<Response> => {
        const response = await originalFetch(input, init);
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (/\/gpt\/histories\/[0-9a-f]{24}\/stream/.test(url) && response.ok) {
          // Keeps each history stream's whole body, read from a copy as it arrives, so the test
          // can check what a resume streamed (the browser keeps no body of a streamed response).
          const holder = window as unknown as {__streamBodies?: Record<string, string>};
          holder.__streamBodies = holder.__streamBodies ?? {};
          const bodies = holder.__streamBodies;
          void response
            .clone()
            .text()
            .then(
              (text) => {
                bodies[url] = text;
              },
              () => {}
            );
          return response;
        }
        if (!url.includes("/gpt/prompt") || !response.body) {
          return response;
        }
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>({
          cancel: () => reader.cancel(),
          pull: async (controller) => {
            try {
              const {done, value} = await reader.read();
              if (done) {
                controller.close();
              } else {
                controller.enqueue(value);
              }
            } catch {
              // The stream was cut below.
            }
          },
          start: (controller) => {
            holder.__cutChatStream = (): void => {
              controller.error(new TypeError("network error"));
              void reader.cancel();
            };
          },
        });
        return new Response(body, {
          headers: response.headers,
          status: response.status,
          statusText: response.statusText,
        });
      };
      window.fetch = cuttableFetch as typeof fetch;
    });
  };

  const send = async (page: Page, text: string): Promise<void> => {
    await page.getByTestId("gpt-input").fill(text);
    await page.getByTestId("gpt-submit").click();
  };

  test("user chats on the durable engine", async ({page}) => {
    await send(page, "Say hello");
    // The first durable turn starts the harness runner, so give it the same room as the other first replies.
    await expect(page.getByText(HELLO)).toBeVisible({timeout: 30_000});
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");

    // A rating on the saved reply sticks (message 0 is the user row, 1 the reply).
    await page.getByTestId("gpt-rate-up-1").waitFor({state: "visible"});
    const rated = page.waitForResponse(
      (response) =>
        /\/gpt\/histories\//.test(response.url()) && response.request().method() === "PATCH"
    );
    await page.getByTestId("gpt-rate-up-1").click();
    expect((await rated).ok()).toBe(true);
    // A saved rating opens its comment field; it is still there after the chat is reopened.
    await expect(page.getByTestId("gpt-rating-comment-1")).toBeVisible();
    const chatTestId = await page
      .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
      .first()
      .getAttribute("data-testid");
    expect(chatTestId).toBeTruthy();
    await page.reload();
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
    await page.getByTestId(chatTestId as string).click();
    await expect(page.getByText(HELLO)).toBeVisible();
    await expect(page.getByTestId("gpt-rating-comment-1")).toBeVisible();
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
    await recordReplyOrder(page);
    await send(page, "and then say hello");
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("and then say hello");

    await expect(page.getByText(HELLO)).toBeVisible({timeout: 20_000});
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
    // The slow reply finished in full before the queued turn's reply first showed.
    expect(
      await page.evaluate(() => (window as unknown as {__replyOrder: string[]}).__replyOrder)
    ).toEqual(["slow", "hello"]);
    // Both turns, in order: the slow prompt, its whole reply, the queued prompt, then its reply.
    const rows = transcriptRowsOf(page);
    await expect(rows).toHaveCount(4);
    await expect(assistantRowsOf(page)).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute("data-testid", /^gpt-message-user-/);
    await expect(rows.nth(0)).toContainText("Write something slow");
    await expect(rows.nth(1)).toHaveAttribute("data-testid", /^gpt-message-assistant-/);
    await expect(rows.nth(1)).toContainText(SLOW_REPLY);
    await expect(rows.nth(2)).toHaveAttribute("data-testid", /^gpt-message-user-/);
    await expect(rows.nth(2)).toContainText("and then say hello");
    await expect(rows.nth(3)).toHaveAttribute("data-testid", /^gpt-message-assistant-/);
    await expect(rows.nth(3)).toContainText(HELLO);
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

    // The client marks the reply stopped at once, so only the saved chat proves the server
    // stopped it: after a reload, the history still holds that reply as stopped, cut before its
    // last chunk, followed by the new turn's reply.
    const chatTestId = await page
      .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
      .first()
      .getAttribute("data-testid");
    expect(chatTestId).toBeTruthy();
    await page.reload();
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
    await page.getByTestId(chatTestId as string).click();
    await expect(page.getByText(HELLO)).toBeVisible();
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveText("Stopped");
    await expect(replyOf(page)).not.toContainText(SLOW_REPLY_END);
    await expect(page.getByText(SLOW_REPLY_END)).toHaveCount(0);
  });

  test("reply continues after a dropped connection", async ({context, page}) => {
    await installStreamCutter(page);
    await page.reload();
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
    // Every prompt POST the page makes: a resume never posts the prompt again.
    const promptPosts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/gpt\/prompt$/.test(new URL(request.url()).pathname)) {
        promptPosts.push(request.url());
      }
    });
    await send(page, "Write something slow");
    await expectPartialSlowReply(page);
    const chatTestId = await page
      .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
      .first()
      .getAttribute("data-testid");
    const chatId = /^gpt-history-([0-9a-f]{24})-clickable$/.exec(chatTestId ?? "")?.[1];
    expect(chatId).toBeTruthy();

    // Cut the live stream and wait for the client's resume of this chat's turn: a GET of its
    // stream that names the turn the send started (`streamId`) and the last event it read
    // (`Last-Event-ID`), answered 200. A follow of the chat's latest turn names neither.
    const resumed = page.waitForResponse(async (response) => {
      const request = response.request();
      const url = new URL(response.url());
      if (request.method() !== "GET" || url.pathname !== `/gpt/histories/${chatId}/stream`) {
        return false;
      }
      const headers = await request.allHeaders();
      return (
        response.status() === 200 &&
        Boolean(url.searchParams.get("streamId")) &&
        Boolean(headers["last-event-id"])
      );
    });
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await page.evaluate(() =>
      (window as unknown as {__cutChatStream: () => void}).__cutChatStream()
    );
    await context.setOffline(false);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
    const resume = await resumed;

    // The resumed response itself streamed the rest of the reply and ended the turn: its body
    // (copied in the page as it arrived) carries the reply's last chunk and the `{done}` frame,
    // so the reply did not come from a separate read of the saved chat.
    const resumeUrl = resume.url();
    await expect
      .poll(() =>
        page.evaluate(
          (url) =>
            (window as unknown as {__streamBodies?: Record<string, string>}).__streamBodies?.[
              url
            ] ?? "",
          resumeUrl
        )
      )
      .toContain('"done":true');
    const resumeBody = await page.evaluate(
      (url) =>
        (window as unknown as {__streamBodies?: Record<string, string>}).__streamBodies?.[url] ??
        "",
      resumeUrl
    );
    expect(resumeBody).toContain(SLOW_REPLY_END);

    // The same reply finishes, once: no second copy of the text, no stale part-written reply
    // beside it, and no stopped or error row.
    await expect(page.getByText(SLOW_REPLY, {exact: true})).toBeVisible({timeout: 30_000});
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    await expect(page.getByText(SLOW_REPLY, {exact: true})).toHaveCount(1);
    await expect(assistantRowsOf(page)).toHaveCount(1);
    await expect(assistantRowsOf(page).first()).toContainText(SLOW_REPLY);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
    expect(promptPosts).toHaveLength(1);
  });

  test("two browsers see the same chat", async ({browser, page}) => {
    // A second browser, signed in as the same user, is open before the reply starts: logging
    // in takes longer than the slow reply takes to stream.
    const secondContext = await browser.newContext();
    try {
      const second = await secondContext.newPage();
      await loginAs(second, AI_HARNESS_USER);
      await second.goto("/ai");
      await second.getByTestId("gpt-input").waitFor({state: "visible"});

      await send(page, "Write something slow");
      await expectPartialSlowReply(page);
      const chatTestId = await page
        .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
        .first()
        .getAttribute("data-testid");
      expect(chatTestId).toBeTruthy();

      await second.getByTestId(chatTestId as string).click();
      // The second browser joins mid-reply: both browsers show the same part-written reply
      // while it is still streaming (its last chunk not yet on either screen).
      let sharedPartial = "";
      await expect
        .poll(async () => {
          const [first, other] = await Promise.all([
            replyOf(page).innerText(),
            replyOf(second).innerText(),
          ]);
          const isShared =
            first.trim() !== "" && first === other && !first.includes(SLOW_REPLY_END);
          sharedPartial = isShared ? first.trim() : "";
          return sharedPartial;
        })
        .toContain(SLOW_REPLY_START);
      await expectReplyInFlight(second);
      await expectReplyInFlight(page);
      await second.screenshot({path: test.info().outputPath("second-browser-mid-stream.png")});
      expect(sharedPartial).not.toBe(SLOW_REPLY);
      expect(SLOW_REPLY.startsWith(sharedPartial)).toBe(true);

      await expect(second.getByText(SLOW_REPLY, {exact: true})).toBeVisible({timeout: 30_000});
      await expect(page.getByText(SLOW_REPLY, {exact: true})).toBeVisible({timeout: 30_000});
      await expect(second.getByText(SLOW_REPLY, {exact: true})).toHaveCount(1);
      await expect(page.getByText(SLOW_REPLY, {exact: true})).toHaveCount(1);
      // Each browser shows the one reply, whole, and no stale part-written copy beside it.
      for (const shown of [page, second]) {
        await expect(shown.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
        await expect(assistantRowsOf(shown)).toHaveCount(1);
        await expect(assistantRowsOf(shown).first()).toContainText(SLOW_REPLY);
      }
    } finally {
      await secondContext.close();
    }
  });

  test("an idle chat in a second browser shows a turn sent from the first", async ({
    browser,
    page,
  }) => {
    await send(page, "Say hello");
    await expect(page.getByText(HELLO, {exact: true})).toBeVisible({timeout: 30_000});
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    const chatTestId = await page
      .getByTestId(/^gpt-history-[0-9a-f]{24}-clickable$/)
      .first()
      .getAttribute("data-testid");
    expect(chatTestId).toBeTruthy();

    const secondContext = await browser.newContext();
    try {
      const second = await secondContext.newPage();
      await loginAs(second, AI_HARNESS_USER);
      await second.goto("/ai");
      await second.getByTestId("gpt-input").waitFor({state: "visible"});
      await second.getByTestId(chatTestId as string).click();
      // The second browser opened the chat and sits idle on it.
      await expect(second.getByText(HELLO, {exact: true})).toBeVisible({timeout: 30_000});
      await expect(second.getByTestId("gpt-submit")).toHaveAccessibleName("Send");

      await send(page, "Write something slow");
      // Without any navigation, the idle browser shows the new turn once it runs.
      await expect(second.getByText(SLOW_REPLY, {exact: true})).toBeVisible({timeout: 60_000});
      await second.screenshot({path: test.info().outputPath("idle-browser-follows-turn.png")});
      for (const shown of [page, second]) {
        await expect(shown.getByTestId("gpt-submit")).toHaveAccessibleName("Send", {
          timeout: 30_000,
        });
        await expect(assistantRowsOf(shown)).toHaveCount(2);
      }
    } finally {
      await secondContext.close();
    }
  });
});
