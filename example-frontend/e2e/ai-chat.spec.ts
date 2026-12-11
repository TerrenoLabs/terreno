import {existsSync, readFileSync} from "node:fs";
import path from "node:path";
import type {Page} from "@playwright/test";

import {expect, test} from "./fixtures/test";
import {AI_CHAT_FEEDBACK_USER, TEST_USER} from "./fixtures/testUsers";
import {getAdminToken} from "./helpers/adminAuth";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {loginAs} from "./helpers/login";
import {
  askCallRow,
  askResultRow,
  assistantRow,
  type HeldGptStream,
  holdGptStream,
  type MockAsk,
  mockedChatRead,
  mockFileUploads,
  mockGptAskStream,
  mockGptBlocks,
  mockGptDocument,
  mockGptStream,
  mockGptStreamSavingHistory,
  mockGptTurns,
  mockSavedHistory,
  mockUnsavedHistories,
  savedHistory,
  unmockGptStream,
  userRow,
} from "./helpers/mockGpt";
import {
  configureE2ePhotoStorage,
  type RoastPhotoIds,
  roastDocument,
  type SeededHistory,
  SIGNED_URL_PREFIX,
  seedGptHistory,
  seedRoastPhotos,
} from "./helpers/seedGptHistory";

const PLAN_ASK: MockAsk = {
  input: {
    default: ["team"],
    options: [
      {description: "Free for one person", id: "starter", label: "Starter"},
      {description: "$20 per seat each month", id: "team", label: "Team"},
      {description: "SSO and a support contract", id: "enterprise", label: "Enterprise"},
    ],
    prompt: "Which plan should I set up for your workspace?",
    select: "one",
    title: "Choose a plan",
  },
  kind: "choice",
  simple: {
    buttons: [
      {
        id: "option:team",
        label: "Team",
        response: {action: "accept", content: {selected: ["team"]}},
        style: "primary",
      },
      {
        id: "option:starter",
        label: "Starter",
        response: {action: "accept", content: {selected: ["starter"]}},
        style: "default",
      },
      {
        id: "option:enterprise",
        label: "Enterprise",
        response: {action: "accept", content: {selected: ["enterprise"]}},
        style: "default",
      },
    ],
    handoff: false,
    kind: "choice",
    text: "Which plan should I set up for your workspace?",
    title: "Choose a plan",
    toolCallId: "call_plan",
  },
  toolCallId: "call_plan",
};

const REGION_ASK: MockAsk = {
  input: {
    options: [
      {id: "us-east", label: "US East (Virginia)"},
      {id: "us-west", label: "US West (Oregon)"},
      {id: "eu", label: "EU (Frankfurt)"},
      {id: "uk", label: "UK (London)"},
      {id: "apac", label: "Asia Pacific (Tokyo)"},
    ],
    prompt: "Where should your data live?",
    select: "one",
    submitLabel: "Use this region",
    title: "Choose a region",
  },
  kind: "choice",
  toolCallId: "call_region",
};

const RECEIPT_ASK: MockAsk = {
  input: {
    accept: ["image", "pdf", "text", "csv"],
    maxFiles: 3,
    prompt: "Upload the receipt for your expense report.",
    submitLabel: "Send receipt",
    title: "Upload a receipt",
  },
  kind: "files",
  toolCallId: "call_receipt",
};

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const RECEIPT_CSV = Buffer.from("date,item,amount\n2026-09-01,Coffee,4.50\n");

/** Opens the receipt ask's picker and picks a PNG and a CSV through the browser's file chooser. */
const pickReceiptFiles = async (page: Page): Promise<void> => {
  await page.getByTestId("gpt-ask-call_receipt-picker").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByText("Document", {exact: true}).click();
  await (await chooser).setFiles([
    {buffer: PNG_BYTES, mimeType: "image/png", name: "receipt.png"},
    {buffer: RECEIPT_CSV, mimeType: "text/csv", name: "items.csv"},
  ]);
};

/** Holds reading picked files (data: or blob: URLs) until `releaseFileReads`, so a turn stays in setup. */
const holdFileReads = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    const target = window as unknown as {__releaseFileReads?: () => void};
    const originalFetch = window.fetch.bind(window);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    target.__releaseFileReads = release;
    const heldFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("blob:") || url.startsWith("data:")) {
        await released;
      }
      return originalFetch(input, init);
    };
    window.fetch = heldFetch as typeof window.fetch;
  });
};

const releaseFileReads = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    (window as unknown as {__releaseFileReads: () => void}).__releaseFileReads();
  });
};

/** Attaches a CSV and submits `prompt`; with file reads held, the turn stays in setup. */
const submitWithAttachment = async (page: Page, prompt: string): Promise<void> => {
  await page.getByTestId("gpt-attach-button").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByText("Document", {exact: true}).click();
  await (await chooser).setFiles([{buffer: RECEIPT_CSV, mimeType: "text/csv", name: "items.csv"}]);
  await page.getByTestId("gpt-input").fill(prompt);
  await page.getByTestId("gpt-submit").click();
};

/**
 * Finishes one turn on a new chat, so the conversation has its id before the test queues. A
 * real server sends the id in `{started}` as the reply begins; a held mock reply can only send it
 * at the end, and GPTChat clears its queue when the open conversation changes.
 */
const startConversation = async (
  page: Page,
  gpt: HeldGptStream,
  historyId: string
): Promise<void> => {
  await page.getByTestId("gpt-input").fill("Hi there");
  await page.getByTestId("gpt-submit").click();
  await expect.poll(() => gpt.requests.length).toBe(1);
  await gpt.release([{text: "Hello! "}, {done: true, historyId, title: "Planning"}]);
  await expect(page.getByText("Hello!")).toBeVisible();
};

test.describe("AI Chat", () => {
  test.beforeEach(async ({page}) => {
    await mockUnsavedHistories(page);
    await loginAs(page);
    await page.goto("/ai");
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
  });

  test.afterEach(async ({page}) => {
    await unmockGptStream(page);
  });

  test("AI chat screen renders", async ({page}) => {
    await expect(page.getByTestId("chat")).toBeVisible();
    await expect(page.locator('[data-testid^="example-gpt-mascot-"]')).toHaveCount(1);
    await expect(page.getByTestId("gpt-input")).toBeVisible();
    await expect(page.getByTestId("gpt-submit")).toBeVisible();
    await expect(page.getByTestId("gpt-new-chat-button")).toBeVisible();
  });

  test("can type and submit a message", async ({page}) => {
    await mockGptStream(page, "Hello! I am a mock AI assistant.");

    await page.getByTestId("gpt-input").fill("Say hello");
    await page.getByTestId("gpt-submit").click();

    // Wait for the streamed response text to appear
    await page.getByText("Hello! I am a mock AI assistant.").waitFor({state: "visible"});
    await expect(page.getByText("Hello! I am a mock AI assistant.")).toBeVisible();
  });

  test("shows API key input when button clicked", async ({page}) => {
    await page.getByTestId("gpt-api-key-button").click();
    await page.getByTestId("gpt-api-key-input").waitFor({state: "visible"});
    await expect(page.getByTestId("gpt-api-key-input")).toBeVisible();
  });

  test("can start a new chat", async ({page}) => {
    await mockGptStream(page, "First response");

    // Send a message to start a conversation
    await page.getByTestId("gpt-input").fill("First message");
    await page.getByTestId("gpt-submit").click();
    await page.getByText("First response").waitFor({state: "visible"});

    // Click new chat button
    await page.getByTestId("gpt-new-chat-button").click();

    // The response text from the previous conversation should be gone
    await expect(page.getByText("First response")).not.toBeVisible();
    await expect(page.getByTestId("gpt-mascot")).toBeVisible();
  });

  test("conversation the turn saved appears in the sidebar over sync", async ({page}) => {
    const chatTitle = `E2E Chat ${Date.now()}`;
    const gpt = await mockGptStreamSavingHistory(page, {
      responseText: "Sidebar test response",
      title: chatTitle,
      user: TEST_USER,
    });
    try {
      await page.getByTestId("gpt-input").fill("Test sidebar");
      await page.getByTestId("gpt-submit").click();
      await expect(page.getByText("Sidebar test response")).toBeVisible();

      // The app never refetches the list: the saved history arrives as a sync delta.
      await expect(page.getByLabel(`Select chat: ${chatTitle}`)).toBeVisible();
      expect(gpt.saved).toHaveLength(1);
    } finally {
      await gpt.remove();
    }
  });

  test("can rate a message", async ({page, consoleGuard}) => {
    // mockGptStream synthesizes a fake history id; the rating PATCH will 400 because
    // no such history exists on the backend. The test only verifies UI feedback.
    consoleGuard.allow("/gpt/histories/mock-history-");
    consoleGuard.allow("Failed to load resource: the server responded with a status of 400");
    await mockGptStream(page, "Rate this message please.");

    await page.getByTestId("gpt-input").fill("Give me something to rate");
    await page.getByTestId("gpt-submit").click();
    await page.getByText("Rate this message please.").waitFor({state: "visible"});

    // The rating buttons should be visible for the assistant message
    // Message index 0 is the user message, index 1 is the assistant message
    const rateUpButton = page.getByTestId("gpt-rate-up-1");
    await rateUpButton.waitFor({state: "visible"});
    await rateUpButton.click();

    // The button should still be visible after clicking (visual feedback)
    await expect(rateUpButton).toBeVisible();
  });

  test("answers a choice ask with a quick reply and shows the continuation", async ({page}) => {
    const gpt = await mockGptAskStream(page, {
      ask: PLAN_ASK,
      continuation: "You picked the Team plan.",
      title: "Choosing a plan",
    });

    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();

    const card = page.getByTestId("gpt-ask-call_plan");
    await expect(card).toBeVisible();
    await expect(card.getByText("Which plan should I set up for your workspace?")).toBeVisible();
    await page.getByTestId("gpt-ask-call_plan-button-option:team").click();

    await expect(page.getByText("You picked the Team plan.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_plan-summary")).toContainText("You chose: Team");
    await expect(page.getByTestId("gpt-ask-call_plan-button-option:team")).toHaveCount(0);
    expect(gpt.requests).toHaveLength(2);
    expect(gpt.requests[0]).toMatchObject({prompt: "Help me pick a plan"});
    expect(gpt.requests[1]).toMatchObject({
      askResponse: {action: "accept", content: {selected: ["team"]}, toolCallId: "call_plan"},
      historyId: expect.stringMatching(/^mock-history-/),
    });
    expect(gpt.requests[1]).not.toHaveProperty("prompt");
  });

  test("submits a radio choice after showing a rejected answer's errors inline", async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.allow("Failed to load resource: the server responded with a status of 400");
    const gpt = await mockGptAskStream(page, {
      ask: REGION_ASK,
      continuation: "Your data will live in the EU.",
    });
    gpt.rejectNextAnswer({
      fields: [
        {
          code: "OPTION_NOT_OFFERED",
          fix: "Use the id of one of the ask's options.",
          message: "That region is no longer offered. Choose another region.",
          path: "content.selected.0",
        },
      ],
    });

    await page.getByTestId("gpt-input").fill("Where should my data live?");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-ask-call_region")).toBeVisible();

    await page.getByText("UK (London)", {exact: true}).click();
    await page.getByTestId("gpt-ask-call_region-submit").click();
    await expect(page.getByTestId("gpt-ask-call_region-errors")).toContainText(
      "That region is no longer offered."
    );

    await page.getByText("EU (Frankfurt)", {exact: true}).click();
    await page.getByTestId("gpt-ask-call_region-submit").click();

    await expect(page.getByText("Your data will live in the EU.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_region-summary")).toContainText(
      "You chose: EU (Frankfurt)"
    );
    const answers = gpt.requests.map((body) => body.askResponse);
    expect(answers).toEqual([
      undefined,
      {action: "accept", content: {selected: ["uk"]}, toolCallId: "call_region"},
      {action: "accept", content: {selected: ["eu"]}, toolCallId: "call_region"},
    ]);
  });

  test("shows the saved answer when another tab already answered the ask", async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.allow("Failed to load resource: the server responded with a status of 409");
    const gpt = await mockGptAskStream(page, {
      ask: PLAN_ASK,
      continuation: "You picked the Team plan.",
      title: "Choosing a plan",
    });

    const turnEndRead = mockedChatRead(page);
    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-ask-call_plan")).toBeVisible();
    await turnEndRead;

    await gpt.answerElsewhere({
      content: {selected: ["enterprise"]},
      continuation: "You picked the Enterprise plan.",
    });
    await page.getByTestId("gpt-ask-call_plan-button-option:starter").click();

    await expect(page.getByTestId("gpt-ask-call_plan-summary")).toContainText(
      "You chose: Enterprise"
    );
    await expect(page.getByText("You picked the Enterprise plan.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_plan-button-option:starter")).toHaveCount(0);
    expect(gpt.requests.at(-1)).toMatchObject({
      askResponse: {action: "accept", content: {selected: ["starter"]}, toolCallId: "call_plan"},
    });
  });

  test("shows the saved conversation when a turn streams only its end", async ({page}) => {
    const historyId = `mock-history-${Date.now()}`;
    const requests = await mockGptTurns(page, [
      [{text: "Hello! How can I help?"}, {done: true, historyId, title: "Planning"}],
      // Another tab's ask was already pending, so the server dropped this turn's ask unsent.
      [{done: true, historyId, title: "Planning"}],
    ]);

    await page.getByTestId("gpt-input").fill("Hi");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByText("Hello! How can I help?")).toBeVisible();

    await mockSavedHistory(
      page,
      savedHistory({
        historyId,
        pendingAsk: REGION_ASK,
        prompts: [
          userRow("Hi"),
          assistantRow("Hello! How can I help?"),
          userRow("Where should my data live?"),
          askCallRow(REGION_ASK, "pending"),
          userRow("Help me pick a plan"),
          askCallRow(PLAN_ASK, "cancelled"),
          askResultRow(PLAN_ASK, {action: "cancel", reason: "one_ask_at_a_time"}),
        ],
        title: "Planning",
      })
    );
    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();

    await expect(page.getByTestId("gpt-ask-call_plan-summary")).toContainText(
      "Not asked: the assistant asked another question first."
    );
    await expect(page.getByText("Where should my data live?")).toBeVisible();
    await page.getByText("EU (Frankfurt)", {exact: true}).click();
    await expect(page.getByTestId("gpt-ask-call_region-submit")).toBeEnabled();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({historyId, prompt: "Help me pick a plan"});
  });

  test("sends a message that races an answer from another tab, and shows that answer", async ({
    page,
  }) => {
    const gpt = await mockGptAskStream(page, {
      ask: PLAN_ASK,
      continuation: "You picked the Team plan.",
    });

    const turnEndRead = mockedChatRead(page);
    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-ask-call_plan")).toBeVisible();
    await turnEndRead;

    await gpt.answerRacesNextPrompt({
      content: {selected: ["enterprise"]},
      continuation: "You picked the Enterprise plan.",
      prompt: "Actually, never mind",
      reply: "No problem, the Enterprise plan stays.",
    });
    await page.getByTestId("gpt-input").fill("Actually, never mind");
    await page.getByTestId("gpt-submit").click();

    await expect(page.getByText("No problem, the Enterprise plan stays.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_plan-summary")).toContainText(
      "You chose: Enterprise"
    );
    await expect(page.getByText("Actually, never mind")).toBeVisible();
    await expect(page.getByText(/try again/)).toHaveCount(0);
    expect(gpt.requests.at(-1)).toMatchObject({
      historyId: expect.stringMatching(/^mock-history-/),
      prompt: "Actually, never mind",
    });
  });

  test("answers an ask on a new chat before the turn's end arrives", async ({page}) => {
    const gpt = await mockGptAskStream(page, {
      ask: PLAN_ASK,
      continuation: "You picked the Team plan.",
      title: "Choosing a plan",
    });
    gpt.holdNextDone();

    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();
    await page.getByTestId("gpt-ask-call_plan-button-option:team").click();

    await expect(page.getByText("You picked the Team plan.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_plan-summary")).toContainText("You chose: Team");
    expect(gpt.requests).toHaveLength(2);
    expect(gpt.requests[1]).toMatchObject({
      askResponse: {action: "accept", content: {selected: ["team"]}, toolCallId: "call_plan"},
      historyId: expect.stringMatching(/^mock-history-/),
    });
  });

  test("shows the result card of a host tool as soon as its approval runs it", async ({page}) => {
    const historyId = `mock-history-${Date.now()}`;
    const approvalAsk = {
      input: {
        confirmLabel: "Delete",
        denyLabel: "Keep them",
        destructive: true,
        prompt: "Delete all of your completed todos? You can't undo this.",
        title: "Delete completed todos",
      },
      kind: "confirm",
      origin: "approval",
      toolCallId: "call_approval",
      toolName: "deleteCompletedTodos",
    };
    const requests = await mockGptTurns(page, [
      [
        {ask: approvalAsk, historyId},
        {done: true, historyId, pendingAsk: approvalAsk, title: "Cleaning up todos"},
      ],
      // A resumed approval streams no {toolCall}: the call was streamed by the turn that paused.
      [
        {askResolved: {action: "accept", toolCallId: "call_approval"}},
        {
          toolResult: {
            result: {deleted: 2, titles: ["Buy milk", "File taxes"]},
            toolCallId: "call_delete",
            toolName: "deleteCompletedTodos",
          },
        },
        {text: "Deleted 2 completed todos: Buy milk, File taxes."},
        {done: true, historyId, title: "Cleaning up todos"},
      ],
    ]);

    await page.getByTestId("gpt-input").fill("Delete my completed todos");
    await page.getByTestId("gpt-submit").click();
    await page.getByTestId("gpt-ask-call_approval-button-approve").click();

    await expect(page.getByText("Deleted 2 completed todos: Buy milk, File taxes.")).toBeVisible();
    const resultCard = page.getByLabel("Tool: deleteCompletedTodos");
    await expect(resultCard).toBeVisible();
    await resultCard.click();
    await expect(page.getByText(/"deleted": 2/)).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_approval-summary")).toContainText(
      "You confirmed: Delete"
    );
    expect(requests[1]).toMatchObject({
      askResponse: {action: "accept", content: {confirmed: true}, toolCallId: "call_approval"},
      historyId,
    });
  });

  test("sends picked files as data URLs when the server has no file storage, after a rejected file", async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.allow("Failed to load resource: the server responded with a status of 404");
    consoleGuard.allow("Failed to load resource: the server responded with a status of 400");
    const uploads = await mockFileUploads(page);
    const gpt = await mockGptAskStream(page, {
      ask: RECEIPT_ASK,
      continuation: "You sent 2 files: receipt.png and items.csv.",
      title: "Uploading a receipt",
    });
    gpt.rejectNextAnswer({
      fields: [
        {
          code: "MIME_MISMATCH",
          fix: "Send the file with its real type, or a file that is image/png.",
          message: "The file is declared as image/png, but its bytes are text.",
          path: "content.files.0",
        },
      ],
    });

    await page.getByTestId("gpt-input").fill("Upload a receipt");
    await page.getByTestId("gpt-submit").click();
    const card = page.getByTestId("gpt-ask-call_receipt");
    await expect(card.getByText("Upload the receipt for your expense report.")).toBeVisible();
    await pickReceiptFiles(page);
    await expect(page.getByTestId("gpt-ask-call_receipt-selected")).toContainText("items.csv");

    await page.getByTestId("gpt-ask-call_receipt-submit").click();
    await expect(page.getByTestId("gpt-ask-call_receipt-errors")).toContainText(
      "The file is declared as image/png, but its bytes are text."
    );
    // Button ignores a second press within 500 ms, and the mocked rejection arrives sooner.
    await page.waitForTimeout(510);
    await page.getByTestId("gpt-ask-call_receipt-submit").click();

    await expect(page.getByText("You sent 2 files: receipt.png and items.csv.")).toBeVisible();
    await expect(page.getByTestId("gpt-ask-call_receipt-summary")).toContainText(
      "You sent 2 files: receipt.png, items.csv"
    );
    expect(uploads).toEqual(["receipt.png"]);
    const answers = gpt.requests.map((body) => body.askResponse);
    const dataUrlAnswer = {
      action: "accept",
      content: {
        files: [
          {
            filename: "receipt.png",
            mimeType: "image/png",
            size: PNG_BYTES.length,
            url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          },
          {
            filename: "items.csv",
            mimeType: "text/csv",
            size: RECEIPT_CSV.length,
            url: `data:text/csv;base64,${RECEIPT_CSV.toString("base64")}`,
          },
        ],
      },
      toolCallId: "call_receipt",
    };
    expect(answers).toEqual([undefined, dataUrlAnswer, dataUrlAnswer]);
  });

  test("uploads picked files and answers with their ids when the server has file storage", async ({
    page,
  }) => {
    const uploads = await mockFileUploads(page, {
      uploads: [
        {id: "66f0c0ffee0000000000000a", size: PNG_BYTES.length},
        {id: "66f0c0ffee0000000000000b", size: RECEIPT_CSV.length},
      ],
    });
    const gpt = await mockGptAskStream(page, {
      ask: RECEIPT_ASK,
      continuation: "Both files arrived.",
    });

    await page.getByTestId("gpt-input").fill("Upload a receipt");
    await page.getByTestId("gpt-submit").click();
    await pickReceiptFiles(page);
    await page.getByTestId("gpt-ask-call_receipt-submit").click();

    await expect(page.getByText("Both files arrived.")).toBeVisible();
    expect(uploads).toEqual(["receipt.png", "items.csv"]);
    expect(gpt.requests[1]?.askResponse).toEqual({
      action: "accept",
      content: {
        files: [
          {
            fileId: "66f0c0ffee0000000000000a",
            filename: "receipt.png",
            mimeType: "image/png",
            size: PNG_BYTES.length,
          },
          {
            fileId: "66f0c0ffee0000000000000b",
            filename: "items.csv",
            mimeType: "text/csv",
            size: RECEIPT_CSV.length,
          },
        ],
      },
      toolCallId: "call_receipt",
    });
  });

  test("renders a ref bar chart and sends a follow-up reply", async ({page}) => {
    await mockGptBlocks(page);

    await page.getByTestId("gpt-input").fill("Show signups");
    await page.getByTestId("gpt-submit").click();

    await expect(page.getByText("Jan")).toBeVisible();
    await expect(page.getByText("Feb")).toBeVisible();
    await expect(page.getByText("Web")).toBeVisible();
    await expect(page.getByText("3 components")).toBeVisible();
    await page.getByTestId("blocks-2-export_btn").scrollIntoViewIfNeeded();
    await saveChatShot(page, "blocks-chat-chart.png");

    await page.getByTestId("blocks-2-export_btn").click();
    await expect(page.getByTestId("blocks-2-export_btn")).toHaveCount(0);
    await page.getByTestId("blocks-2-weekly").click();

    await expect(page.getByText("Show weekly signups")).toBeVisible();
    await expect(page.getByText("Here is the weekly view.")).toBeVisible();
    const scrollToBottom = page.getByText("Scroll to bottom");
    if (await scrollToBottom.isVisible()) {
      await scrollToBottom.click();
      await scrollToBottom.waitFor({state: "hidden"});
    }
    await saveChatShot(page, "blocks-chat-reply.png");
  });

  test("user can queue messages while a reply streams", async ({page}) => {
    const gpt = await holdGptStream(page);
    await startConversation(page, gpt, "mock-history-queue");

    await page.getByTestId("gpt-input").fill("Plan a trip to Europe");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(2);

    // The reply is still streaming: Send reads Queue and each message waits above the composer.
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Queue");
    await page.getByTestId("gpt-input").fill("only look at Portugal");
    await page.getByTestId("gpt-submit").click();
    await page.getByTestId("gpt-input").fill("and under $800");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-queue")).toBeVisible();
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("only look at Portugal");
    await expect(page.getByTestId("gpt-queue-item-1")).toHaveText("and under $800");
    expect(gpt.requests).toHaveLength(2);

    await gpt.release([
      {text: "Here are some cities. "},
      {done: true, historyId: "mock-history-queue", title: "Trip"},
    ]);

    // The reply's end sends the whole queue as one prompt, and the queue empties.
    await expect.poll(() => gpt.requests.length).toBe(3);
    expect(gpt.requests[2]).toMatchObject({
      historyId: "mock-history-queue",
      prompt: "only look at Portugal\n\nand under $800",
    });
    expect(gpt.requests[2]).not.toHaveProperty("interrupt");
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);

    await gpt.release([
      {text: "Lisbon and Porto fit. "},
      {done: true, historyId: "mock-history-queue", title: "Trip"},
    ]);
    await expect(page.getByText("Lisbon and Porto fit.")).toBeVisible();
    expect(gpt.requests).toHaveLength(3);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
  });

  test("user can send now to interrupt a reply", async ({page}) => {
    const gpt = await holdGptStream(page);
    const historyId = "mock-history-send-now";
    // Send now needs the conversation's id, so the reply it stops is in an existing chat.
    await startConversation(page, gpt, historyId);

    await page.getByTestId("gpt-input").fill("Plan a trip to Europe");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(2);

    await page.getByTestId("gpt-input").fill("Just Portugal, keep it short");
    await page.getByTestId("gpt-send-now").click();

    // The new prompt goes out at once with interrupt, and the reply it cut off shows Stopped.
    await expect.poll(() => gpt.requests.length).toBe(3);
    expect(gpt.requests[2]).toMatchObject({
      historyId,
      interrupt: true,
      prompt: "Just Portugal, keep it short",
    });
    await expect(page.getByTestId("gpt-message-stopped-3")).toBeVisible();
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);

    await gpt.release([{text: "Lisbon, then Porto. "}, {done: true, historyId, title: "Trip"}]);
    await expect(page.getByText("Lisbon, then Porto.")).toBeVisible();
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    // The stopped reply keeps its caption after the new turn ends, and nothing else is stopped.
    await expect(page.getByTestId("gpt-message-stopped-3")).toBeVisible();
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(1);
    await expect(page.getByText("Failed to get response. Please try again.")).toHaveCount(0);
    expect(gpt.requests).toHaveLength(3);
  });

  test("user can send now while the reply before it is still preparing its attachment", async ({
    page,
  }) => {
    const gpt = await holdGptStream(page);
    const historyId = "mock-history-send-now-setup";
    await startConversation(page, gpt, historyId);
    await holdFileReads(page);
    await submitWithAttachment(page, "Summarize this receipt");
    await page.getByTestId("gpt-input").fill("Only the total, please");
    await page.getByTestId("gpt-send-now").click();

    // Send now waits for the earlier prompt to go out, so the server receives and stops it.
    expect(gpt.requests).toHaveLength(1);
    await releaseFileReads(page);
    await expect.poll(() => gpt.requests.length).toBe(3);
    expect(gpt.requests[1]).toMatchObject({historyId, prompt: "Summarize this receipt"});
    expect(gpt.requests[1]).not.toHaveProperty("interrupt");
    expect(gpt.requests[2]).toMatchObject({
      historyId,
      interrupt: true,
      prompt: "Only the total, please",
    });

    await gpt.release([{text: "The total is $4.50. "}, {done: true, historyId, title: "Receipt"}]);
    await expect(page.getByText("The total is $4.50.")).toBeVisible();
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(1);
  });

  test("send now pressed before a chat switch never lands in the chat opened next", async ({
    page,
  }) => {
    const gpt = await holdGptStream(page);
    await startConversation(page, gpt, "mock-history-send-now-left");
    await holdFileReads(page);
    await submitWithAttachment(page, "Summarize this receipt");
    await page.getByTestId("gpt-input").fill("Only the total, please");
    await page.getByTestId("gpt-send-now").click();

    // The user opens a new chat while the earlier prompt is still preparing its attachment.
    await page.getByTestId("gpt-new-chat-button").click();
    await expect(page.getByTestId("gpt-mascot")).toBeVisible();
    await releaseFileReads(page);
    await expect.poll(() => gpt.requests.length).toBe(2);
    expect(gpt.requests[1]).toMatchObject({prompt: "Summarize this receipt"});

    // Nothing from the left chat shows in the new one, and Send now sent nothing into it.
    await expect(page.getByText("Only the total, please")).toHaveCount(0);
    await expect(page.getByText("Summarize this receipt")).toHaveCount(0);
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
    await expect(page.getByTestId("gpt-mascot")).toBeVisible();
    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    expect(gpt.requests).toHaveLength(2);
  });

  test("pressing send now twice while the reply before it is preparing sends each in order", async ({
    page,
  }) => {
    const gpt = await holdGptStream(page);
    const historyId = "mock-history-send-now-twice";
    await startConversation(page, gpt, historyId);
    await holdFileReads(page);
    await submitWithAttachment(page, "Summarize this receipt");
    await page.getByTestId("gpt-input").fill("Only the total, please");
    await page.getByTestId("gpt-send-now").click();
    await page.getByTestId("gpt-input").fill("Actually, list the items");
    await page.getByTestId("gpt-send-now").click();

    // Both Send nows wait for the earlier prompt, then go out one after the other, each stopping
    // the turn before it.
    expect(gpt.requests).toHaveLength(1);
    await releaseFileReads(page);
    await expect.poll(() => gpt.requests.length).toBe(4);
    expect(gpt.requests[1]).toMatchObject({historyId, prompt: "Summarize this receipt"});
    expect(gpt.requests[2]).toMatchObject({
      historyId,
      interrupt: true,
      prompt: "Only the total, please",
    });
    expect(gpt.requests[3]).toMatchObject({
      historyId,
      interrupt: true,
      prompt: "Actually, list the items",
    });

    await gpt.release([{text: "Coffee, $4.50. "}, {done: true, historyId, title: "Receipt"}]);
    await expect(page.getByText("Coffee, $4.50.")).toBeVisible();
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(2);
  });

  test("queued message waits when the reply asks a question", async ({page}) => {
    const gpt = await holdGptStream(page);
    const historyId = "mock-history-held-queue";
    await startConversation(page, gpt, historyId);

    await page.getByTestId("gpt-input").fill("Help me pick a plan");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(2);
    await page.getByTestId("gpt-input").fill("the cheapest one is fine");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("the cheapest one is fine");

    await gpt.release([
      {ask: PLAN_ASK, historyId},
      {done: true, historyId, pendingAsk: {toolCallId: PLAN_ASK.toolCallId}},
    ]);

    // The reply ended on an ask, so the queue holds instead of cancelling it.
    await expect(page.getByTestId("gpt-ask-call_plan")).toBeVisible();
    await expect(page.getByTestId("gpt-queue-held")).toBeVisible();
    expect(gpt.requests).toHaveLength(2);

    // Answering the ask leaves the queue in place.
    await page.getByTestId("gpt-ask-call_plan-button-option:team").click();
    await expect.poll(() => gpt.requests.length).toBe(3);
    expect(gpt.requests[2]).toMatchObject({
      askResponse: {action: "accept", toolCallId: "call_plan"},
      historyId,
    });
    await gpt.release([
      {askResolved: {action: "accept", toolCallId: "call_plan"}},
      {text: "You picked the Team plan. "},
      {done: true, historyId, title: "Choosing a plan"},
    ]);
    await expect(page.getByText("You picked the Team plan.")).toBeVisible();
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("the cheapest one is fine");
    await expect(page.getByTestId("gpt-queue-held")).toBeVisible();
    expect(gpt.requests).toHaveLength(3);

    // Send now sends the held queue.
    await page.getByTestId("gpt-send-now").click();
    await expect.poll(() => gpt.requests.length).toBe(4);
    expect(gpt.requests[3]).toMatchObject({historyId, prompt: "the cheapest one is fine"});
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);
    await gpt.release([
      {text: "Then Starter is the one. "},
      {done: true, historyId, title: "Choosing a plan"},
    ]);
    await expect(page.getByText("Then Starter is the one.")).toBeVisible();
    // Nothing was streaming when Send now was pressed, so no reply is marked Stopped.
    await expect(page.locator('[data-testid^="gpt-message-stopped-"]')).toHaveCount(0);
  });

  test("queued message waits when the reply fails", async ({page, consoleGuard}) => {
    consoleGuard.allow("The reply ended with an error frame");
    const gpt = await holdGptStream(page);
    const historyId = "mock-history-failed-queue";
    await startConversation(page, gpt, historyId);

    await page.getByTestId("gpt-input").fill("Summarize my week");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(2);
    await page.getByTestId("gpt-input").fill("and keep it short");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("and keep it short");

    await gpt.release([{error: "The model is unavailable"}, {done: true, historyId}]);

    // The reply failed, so the queue holds rather than sending into a broken turn.
    await expect(page.getByText("Error: The model is unavailable")).toBeVisible();
    await expect(page.getByTestId("gpt-queue-held")).toBeVisible();
    await expect(page.getByTestId("gpt-queue-item-0")).toHaveText("and keep it short");
    expect(gpt.requests).toHaveLength(2);

    // Send sends the held queue once the user chooses to.
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(3);
    expect(gpt.requests[2]).toMatchObject({historyId, prompt: "and keep it short"});
    await expect(page.getByTestId("gpt-queue")).toHaveCount(0);
  });

  test.describe("rich roast reply", () => {
    const ROAST_PROMPT =
      "Give me a plan for a sunday lamb roast, I'm having friends over still figuring out numbers tbh";
    // Served for every signed photo URL: the only storage call the browser makes.
    const FIXTURE_IMAGE = readFileSync(
      path.resolve(__dirname, "../assets/gptMascots/mascot-1.png")
    );
    // + scales every amount from the 5-person stepper the agent wrote.
    const SIX_PERSON_LIST = [
      "Number of people: 6 People",
      "Bone-in leg of lamb: 2.4 kg",
      "Potatoes: 1800 g",
      "Carrots: 10",
      "Parsnips: 6",
      "Tenderstem broccoli: 750 g",
      "Apples for crumble: 5",
    ].join("\n");

    let photoIds: RoastPhotoIds = {};
    let restoreStorage: (() => Promise<void>) | undefined;
    let history: SeededHistory | undefined;

    test.use({permissions: ["clipboard-read", "clipboard-write"]});

    test.beforeAll(async () => {
      photoIds = await seedRoastPhotos();
      restoreStorage = await configureE2ePhotoStorage();
    });

    test.afterAll(async () => {
      await restoreStorage?.();
    });

    test.beforeEach(async ({page}) => {
      // The stored reply is the one the mocked model streams, so callbacks resolve `msg-1` to it.
      const document = roastDocument(photoIds);
      history = await seedGptHistory({
        prompt: ROAST_PROMPT,
        reply: document,
        title: "Sunday lamb roast",
        user: TEST_USER,
      });
      await mockGptDocument(page, {
        document,
        historyId: history.historyId,
        title: "Sunday lamb roast",
      });
      await page.route(`${SIGNED_URL_PREFIX}**`, (route) =>
        route.fulfill({body: FIXTURE_IMAGE, contentType: "image/png", status: 200})
      );
    });

    test.afterEach(async ({page}) => {
      await page.unroute(`${SIGNED_URL_PREFIX}**`);
      await history?.remove();
    });

    test("user scales the roast, ticks a step, and copies the shopping list", async ({page}) => {
      const photoUrlRequests = new Set<string>();
      page.on("response", (response) => {
        const match = /\/photoLibrary\/([0-9a-f]{24})\/url$/.exec(new URL(response.url()).pathname);
        if (match?.[1] && response.status() === 200) {
          photoUrlRequests.add(match[1]);
        }
      });

      await page.getByTestId("gpt-input").fill(ROAST_PROMPT);
      await page.getByTestId("gpt-submit").click();

      const stepperValue = page.getByTestId("blocks-8-0-value");
      await expect(stepperValue).toHaveText("5");
      await expect(page.getByTestId("blocks-8-0-items")).toContainText("2.0 kg");

      // Gallery and list photos load through GET /photoLibrary/:id/url and the stubbed download.
      for (const index of [0, 1, 2]) {
        await expect(page.getByTestId(`blocks-1-image-${index}-image`)).toBeVisible();
        await expect(page.getByTestId(`blocks-1-image-${index}-placeholder`)).toHaveCount(0);
      }
      for (const index of [0, 1, 2, 3, 4]) {
        await expect(page.getByTestId(`blocks-5-item-${index}-image`)).toBeVisible();
      }
      await expect.poll(() => [...photoUrlRequests].sort()).toEqual(Object.values(photoIds).sort());
      await page.getByTestId("blocks-1").scrollIntoViewIfNeeded();
      await saveChatShot(page, "roast-photos.png");

      const scaled = page.waitForResponse(
        (response) =>
          response.url().endsWith("/gpt/actions") && response.request().method() === "POST"
      );
      await page.getByTestId("blocks-8-0-guests_increase").click();
      const scaleResponse = await scaled;
      expect(scaleResponse.status()).toBe(200);
      expect(scaleResponse.request().postDataJSON()).toMatchObject({
        blockId: "guests",
        historyId: history?.historyId,
        messageId: "msg-1",
        name: "scaleStepper",
        payload: {value: 6},
      });
      await expect(stepperValue).toHaveText("6");
      await expect(page.getByTestId("blocks-8-0-items")).toContainText("2.4 kg");
      await expect(page.getByTestId("blocks-8-0-items")).toContainText("1800 g");

      const counter = page.getByTestId("blocks-13-counter");
      await expect(counter).toHaveText("1 of 8");
      const ticked = page.waitForResponse(
        (response) =>
          response.url().endsWith("/gpt/actions") && response.request().method() === "POST"
      );
      await page.getByTestId("blocks-13-cooking_prepare_lamb-row-clickable").click();
      const tickResponse = await ticked;
      expect(tickResponse.status()).toBe(200);
      expect(tickResponse.request().postDataJSON()).toMatchObject({
        blockId: "cooking",
        name: "toggleChecklist",
        payload: {checked: true, itemId: "prepare_lamb"},
      });
      await expect(counter).toHaveText("2 of 8");
      await saveChatShot(page, "roast-checklist-ticked.png");

      await page.getByTestId("blocks-8-1-copy_shopping_list").click();
      await expect(page.getByTestId("blocks-8-1-copy_shopping_list-status-text")).toHaveText(
        "Copied"
      );
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SIX_PERSON_LIST);
      await page.getByTestId("blocks-8-0").scrollIntoViewIfNeeded();
      await saveChatShot(page, "roast-scaled-copied.png");
    });
  });
});

test.describe("AI chat history", () => {
  let first: SeededHistory | undefined;
  let second: SeededHistory | undefined;
  let firstTitle = "";
  let secondTitle = "";

  test.beforeEach(async ({page}) => {
    const stamp = Date.now();
    firstTitle = `History rename ${stamp}`;
    secondTitle = `History delete ${stamp}`;
    // Saved over REST before login, so they reach the app through the first sync.
    first = await seedGptHistory({
      prompt: "What should I cook?",
      reply: "Try a lamb roast.",
      title: firstTitle,
      user: TEST_USER,
    });
    second = await seedGptHistory({
      prompt: "Plan my week",
      reply: "Monday: rest.",
      title: secondTitle,
      user: TEST_USER,
    });
    await loginAs(page);
    await page.goto("/ai");
    await page.getByTestId("gpt-history-sidebar").waitFor({state: "visible"});
    await page.getByLabel(`Select chat: ${firstTitle}`).waitFor({state: "visible"});
  });

  test.afterEach(async () => {
    await first?.remove();
    await second?.remove();
  });

  test("user sees synced chats newest first and opens one", async ({page}) => {
    const titles = await page
      .getByTestId("gpt-history-sidebar")
      .locator('[aria-label^="Select chat: History "]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("aria-label")));
    expect(titles.slice(0, 2)).toEqual([
      `Select chat: ${secondTitle}`,
      `Select chat: ${firstTitle}`,
    ]);

    await page.getByLabel(`Select chat: ${firstTitle}`).click();
    await expect(page.getByText("Try a lamb roast.")).toBeVisible();
    await saveChatShot(page, "ai-chat-history-list.png");
  });

  test("user leaves a chat mid-reply and the other chat stays clean", async ({page}) => {
    const gpt = await holdGptStream(page);
    const leftId = first?.historyId ?? "";
    const openId = second?.historyId ?? "";
    await page.getByLabel(`Select chat: ${firstTitle}`).click();
    await expect(page.getByText("Try a lamb roast.")).toBeVisible();
    await page.getByTestId("gpt-input").fill("And a side dish?");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(1);

    await page.getByLabel(`Select chat: ${secondTitle}`).click();
    await expect(page.getByText("Monday: rest.")).toBeVisible();
    // The left chat's reply arrives only now; none of it reaches the chat on screen.
    await gpt.release([
      {historyId: leftId, started: true, streamId: "left-stream"},
      {text: "Roast potatoes from the left chat."},
      {done: true, historyId: leftId},
    ]);

    await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send");
    await expect(page.getByText("Roast potatoes from the left chat.")).toHaveCount(0);
    await expect(page.getByText("Failed to get response. Please try again.")).toHaveCount(0);
    await expect(page.getByText("Monday: rest.")).toBeVisible();
    await saveChatShot(page, "ai-chat-left-mid-reply.png");
    // The next prompt still belongs to the chat the user opened.
    await page.getByTestId("gpt-input").fill("Add Tuesday");
    await page.getByTestId("gpt-submit").click();
    await expect.poll(() => gpt.requests.length).toBe(2);
    expect(gpt.requests[1]).toMatchObject({historyId: openId, prompt: "Add Tuesday"});
    await unmockGptStream(page);
  });

  test("a queued message holds when resuming the open reply fails", async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.allow("Error resuming reply");
    consoleGuard.allow("status of 500");
    const gpt = await holdGptStream(page);
    let releaseResume: () => void = () => {};
    const resumeHeld = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    await page.route("**/gpt/histories/*/stream**", async (route) => {
      await resumeHeld;
      await route.fulfill({body: "{}", contentType: "application/json", status: 500});
    });
    const title = `History resume ${Date.now()}`;
    const streaming = await seedGptHistory({
      prompts: [
        {text: "Plan a trip", type: "user"},
        {status: "streaming", text: "Lisbon first", type: "assistant"},
      ],
      title,
      user: TEST_USER,
    });
    try {
      await page.getByLabel(`Select chat: ${title}`).click();
      await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Queue");
      await page.getByTestId("gpt-input").fill("Just Portugal");
      await page.getByTestId("gpt-submit").click();
      await expect(page.getByTestId("gpt-queue-item-0")).toBeVisible();

      // Every try of the resume fails (a 5xx is retried within the hook's budget, about 15 s),
      // so the reply did not finish well: the queue holds instead of sending.
      releaseResume();
      await expect(page.getByTestId("gpt-submit")).toHaveAccessibleName("Send", {timeout: 30_000});
      await expect(page.getByTestId("gpt-queue-held")).toBeVisible();
      await expect(page.getByTestId("gpt-queue-item-0")).toBeVisible();
      expect(gpt.requests).toHaveLength(0);
    } finally {
      releaseResume();
      await page.unroute("**/gpt/histories/*/stream**");
      await unmockGptStream(page);
      await streaming.remove();
    }
  });

  test("user renames a chat and the new title survives a reload", async ({page}) => {
    const historyId = first?.historyId ?? "";
    const renamed = `${firstTitle} (renamed)`;

    await page.getByTestId(`gpt-history-menu-${historyId}`).click();
    await page.getByTestId(`gpt-rename-history-${historyId}`).click();
    await page.getByTestId(`gpt-rename-input-${historyId}`).fill(renamed);
    await page.getByTestId(`gpt-rename-save-${historyId}`).click();

    // Local-first: the sidebar shows the title before the server answers.
    await expect(page.getByLabel(`Select chat: ${renamed}`)).toBeVisible();
    await expect.poll(async () => (await first?.read())?.title).toBe(renamed);

    await page.reload();
    await expect(page.getByLabel(`Select chat: ${renamed}`)).toBeVisible();
    await expect(page.getByLabel(`Select chat: ${firstTitle}`, {exact: true})).toHaveCount(0);
  });

  test("user deletes a chat and it stays gone after a reload", async ({page}) => {
    const historyId = second?.historyId ?? "";

    await page.getByTestId(`gpt-history-menu-${historyId}`).click();
    await page.getByTestId(`gpt-delete-history-${historyId}`).click();

    await expect(page.getByLabel(`Select chat: ${secondTitle}`)).toHaveCount(0);
    await expect.poll(async () => await second?.read()).toBeUndefined();

    await page.reload();
    await page.getByLabel(`Select chat: ${firstTitle}`).waitFor({state: "visible"});
    await expect(page.getByLabel(`Select chat: ${secondTitle}`)).toHaveCount(0);
  });
});

/** Cloud agents attach these shots to the PR. CircleCI has no such directory. */
const saveChatShot = async (page: Page, name: string): Promise<void> => {
  const dir = `${process.env.E2E_ARTIFACTS_DIR ?? "/opt/cursor/artifacts"}/screenshots`;
  if (!existsSync(dir)) {
    return;
  }
  await page.screenshot({fullPage: true, path: `${dir}/${name}`});
};

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const CHAT_COMMENT = "Too vague for my question";

interface HistoryBody {
  data?: {prompts?: Array<{traceId?: string; type?: string}>};
  prompts?: Array<{traceId?: string; type?: string}>;
}

test.describe("AI chat feedback", () => {
  test.beforeEach(async ({page, consoleGuard}) => {
    consoleGuard.allow("Failed to load resource");
    consoleGuard.allow("[syncdb]");
    consoleGuard.allow("[sync]");
    consoleGuard.allow(/WebSocket/i);
    consoleGuard.allow("Sentry not initialized");
    await loginAs(page, AI_CHAT_FEEDBACK_USER);
    await page.goto("/ai");
    await page.getByTestId("gpt-input").waitFor({state: "visible"});
  });

  // Deliberately unmocked: the e2e backend has no model key, so /gpt/prompt answers from the
  // demo agent, saves a real history, and writes a real trace stored as prompts[n].traceId.
  test("chat thumbs down with a comment lands on the reply's trace", async ({page, request}) => {
    const promptResponse = page.waitForResponse(
      (response) => response.url().includes("/gpt/prompt") && response.request().method() === "POST"
    );
    await page.getByTestId("gpt-input").fill("Say hello for the feedback test");
    await page.getByTestId("gpt-submit").click();
    const streamText = await (await promptResponse).text();
    const historyId = /"historyId"\s*:\s*"([0-9a-f]{24})"/.exec(streamText)?.[1];
    expect(historyId, "the stream names the saved history").toBeTruthy();

    // Message 0 is the user row, 1 is the assistant reply.
    await page.getByTestId("gpt-rate-down-1").waitFor({state: "visible"});
    await page.getByTestId("gpt-rate-down-1").click();
    await page.getByTestId("gpt-rating-comment-1-input").fill(CHAT_COMMENT);
    await page.getByTestId("gpt-rating-comment-1-send").click();
    await page.getByTestId("gpt-rating-comment-1-sent").waitFor({state: "visible"});

    const headers = {authorization: `Bearer ${await getAdminToken(request)}`};
    const historyRes = await request.get(`${API_URL}/gpt/histories/${historyId}`, {headers});
    expect(historyRes.ok(), await historyRes.text()).toBe(true);
    const historyBody = (await historyRes.json()) as HistoryBody;
    const prompts = historyBody.data?.prompts ?? historyBody.prompts ?? [];
    const traceId = prompts.find((prompt) => prompt.type === "assistant")?.traceId;
    expect(traceId, "the assistant row stores its trace id").toBeTruthy();

    await expect
      .poll(async () => {
        const detail = await request.get(`${API_URL}/ai/observability/traces/${traceId}`, {
          headers,
        });
        if (!detail.ok()) {
          return [];
        }
        const scores =
          ((await detail.json()) as {data?: {scores?: Array<Record<string, unknown>>}}).data
            ?.scores ?? [];
        return scores.filter((score) => score.source === "user-feedback");
      })
      .toEqual([
        expect.objectContaining({
          comment: CHAT_COMMENT,
          name: "thumbs_up",
          source: "user-feedback",
          value: false,
        }),
      ]);
  });

  test.describe("copy signal", () => {
    test.use({permissions: ["clipboard-read", "clipboard-write"]});

    // A reply streamed in this session carries its trace through the synced history row.
    test("copying a just-streamed reply sends the copied signal for its trace", async ({page}) => {
      await page.getByTestId("gpt-input").fill("Say hello for the copy test");
      await page.getByTestId("gpt-submit").click();
      await page.getByTestId("gpt-copy-msg-1").waitFor({state: "visible"});
      const feedback = page.waitForRequest(
        (sent) => sent.url().includes("/feedback") && sent.method() === "POST"
      );
      await page.getByTestId("gpt-copy-msg-1").click();
      expect((await feedback).postDataJSON()).toEqual({signal: "copied"});
    });

    // An older history row has no traceId, so copying it must not call the feedback route.
    test("copying a reply with no trace id sends no feedback request", async ({page, request}) => {
      const token = await signUpOrSignInBetterAuth(request, {
        email: AI_CHAT_FEEDBACK_USER.email,
        name: AI_CHAT_FEEDBACK_USER.name,
        password: AI_CHAT_FEEDBACK_USER.password,
      });
      const created = await request.post(`${API_URL}/gpt/histories`, {
        data: {
          prompts: [
            {text: "An older question", type: "user"},
            {text: "An older reply without a trace", type: "assistant"},
          ],
          title: "Older chat",
        },
        headers: {authorization: `Bearer ${token}`},
      });
      expect(created.ok(), await created.text()).toBe(true);
      const createdBody = (await created.json()) as {data?: {_id?: string; id?: string}};
      const historyId = createdBody.data?._id ?? createdBody.data?.id;
      expect(historyId, "the created history id").toBeTruthy();

      const feedbackRequests: string[] = [];
      page.on("request", (sent) => {
        if (sent.url().includes("/feedback")) {
          feedbackRequests.push(sent.url());
        }
      });
      await page.reload();
      await page.getByTestId(`gpt-history-${historyId}-clickable`).click();
      await page.getByTestId("gpt-copy-msg-1").click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("An older reply without a trace");
      await page.waitForLoadState("networkidle");
      expect(feedbackRequests).toEqual([]);
    });
  });
});

test.describe("AI chat stopped reply", () => {
  let stopped: SeededHistory | undefined;
  let stoppedTitle = "";

  test.beforeEach(async ({page}) => {
    stoppedTitle = `Stopped reply ${Date.now()}`;
    // Saved over REST before login, so the stopped reply reaches the app through the first sync.
    stopped = await seedGptHistory({
      prompt: "Plan a trip to Europe",
      reply: "Here are three options: 1. Lisb",
      replyStatus: "interrupted",
      title: stoppedTitle,
      user: TEST_USER,
    });
    await loginAs(page);
    await page.goto("/ai");
    await page.getByTestId("gpt-history-sidebar").waitFor({state: "visible"});
    await page.getByLabel(`Select chat: ${stoppedTitle}`).waitFor({state: "visible"});
  });

  test.afterEach(async () => {
    await stopped?.remove();
  });

  test("user sees Stopped under a reply that was interrupted", async ({page}) => {
    await page.getByLabel(`Select chat: ${stoppedTitle}`).click();

    await expect(page.getByText("Here are three options: 1. Lisb")).toBeVisible();
    await expect(page.getByTestId("gpt-message-stopped-1")).toHaveText("Stopped");
  });
});
