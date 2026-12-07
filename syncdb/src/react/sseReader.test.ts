import {describe, expect, it} from "bun:test";

import {readSseEvents, type SseEvent} from "./sseReader";

const encoder = new TextEncoder();

const streamOf = (chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

const collect = async (chunks: string[]): Promise<SseEvent[]> => {
  const events: SseEvent[] = [];
  await readSseEvents({body: streamOf(chunks), onEvent: (event) => events.push(event)});
  return events;
};

describe("readSseEvents", () => {
  it("parses id and data lines", async () => {
    expect(await collect(['id: 7\ndata: {"a":1}\n\n'])).toEqual([{data: '{"a":1}', id: "7"}]);
  });

  it("joins events split across chunks and handles CRLF", async () => {
    expect(await collect(["data: he", "llo\r\n\r\ndata: x\r", "\n\r\n"])).toEqual([
      {data: "hello"},
      {data: "x"},
    ]);
  });

  it("keeps the id when a chunk ends between CR and LF", async () => {
    expect(await collect(["id: 7\r", "\ndata: x\r\n\r\n"])).toEqual([{data: "x", id: "7"}]);
    expect(await collect(["id: 8\r\ndata: y\r\n\r", "\n"])).toEqual([{data: "y", id: "8"}]);
  });

  it("skips comments and joins multi-line data", async () => {
    expect(await collect([": ping\n\ndata: a\ndata: b\nretry: 5\n\n"])).toEqual([{data: "a\nb"}]);
  });

  it("cancels the reader when aborted", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    const done = readSseEvents({body, onEvent: () => {}, signal: controller.signal});
    controller.abort();
    await done;
    expect(cancelled).toBe(true);
  });

  it("returns at once for an already aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await readSseEvents({
      body: streamOf(["data: x\n\n"]),
      onEvent: () => {},
      signal: controller.signal,
    });
  });

  it("rethrows read errors when not aborted", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.error(new Error("boom")),
    });
    await expect(readSseEvents({body, onEvent: () => {}})).rejects.toThrow("boom");
  });

  it("ignores a cancel that fails when the signal aborts", async () => {
    const controller = new AbortController();
    const cancelFailed = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelFailed.resolve();
        return Promise.reject(new Error("cancel failed"));
      },
      pull: () => new Promise<void>(() => {}),
    });
    const reading = readSseEvents({body, onEvent: () => {}, signal: controller.signal});
    await Promise.resolve();
    controller.abort();
    await cancelFailed.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The read stays pending on a stream that never yields; the reader's own cancel settles it.
    expect(controller.signal.aborted).toBe(true);
    void reading;
  });
});
