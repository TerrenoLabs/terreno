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
});
