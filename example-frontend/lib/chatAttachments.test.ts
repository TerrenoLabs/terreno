import {describe, expect, it, spyOn} from "bun:test";

import {prepareAttachments} from "@/lib/chatAttachments";

describe("prepareAttachments", () => {
  it("reads each file into the attachment the API takes", async () => {
    const prepared = await prepareAttachments({
      files: [
        {mimeType: "image/png", name: "cat.png", uri: "blob:cat"},
        {mimeType: "application/pdf", name: "plan.pdf", uri: "blob:plan"},
      ],
      read: async (uri) => `data:${uri}`,
    });
    expect(prepared).toEqual({
      attachments: [
        {filename: "cat.png", mimeType: "image/png", type: "image", url: "data:blob:cat"},
        {filename: "plan.pdf", mimeType: "application/pdf", type: "file", url: "data:blob:plan"},
      ],
      ok: true,
    });
  });

  it("resolves with a message naming the file it could not read, instead of rejecting", async () => {
    const prepared = await prepareAttachments({
      files: [
        {mimeType: "image/png", name: "cat.png", uri: "blob:cat"},
        {mimeType: "image/png", name: "gone.png", uri: "blob:gone"},
      ],
      read: async (uri) => {
        if (uri === "blob:gone") {
          throw new TypeError("Failed to fetch");
        }
        return `data:${uri}`;
      },
    });
    expect(prepared).toEqual({
      message: "Could not read gone.png. Remove it and send again.",
      ok: false,
    });
  });

  it("keeps the file name, its location and the reader's error out of every log", async () => {
    const logged: unknown[] = [];
    const spies = (["debug", "error", "info", "log", "warn"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]): void => {
        logged.push(...args);
      })
    );
    try {
      await prepareAttachments({
        files: [{mimeType: "image/png", name: "jane-doe-chart.png", uri: "file:///Users/jane/x"}],
        read: async () => {
          throw new Error("NotReadableError: file:///Users/jane/x jane-doe-chart.png");
        },
      });
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    const text = logged
      .map((entry) => (entry instanceof Error ? `${entry.message} ${entry.stack}` : String(entry)))
      .join(" ");
    expect(text).not.toContain("jane-doe-chart");
    expect(text).not.toContain("/Users/jane");
    expect(logged.some((entry) => entry instanceof Error)).toBe(false);
  });
});
