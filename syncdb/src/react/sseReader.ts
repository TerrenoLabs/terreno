/** One parsed server-sent event. */
export interface SseEvent {
  /** The joined `data:` lines. */
  data: string;
  /** The `id:` line, when the event carried one. */
  id?: string;
}

/** Parses one blank-line-delimited SSE block; comment-only blocks return undefined. */
const parseBlock = (block: string): SseEvent | undefined => {
  const dataLines: string[] = [];
  let id: string | undefined;
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) {
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const rawValue = separator === -1 ? "" : line.slice(separator + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "data") {
      dataLines.push(value);
    } else if (field === "id") {
      id = value;
    }
  }
  if (dataLines.length === 0) {
    return undefined;
  }
  return id === undefined ? {data: dataLines.join("\n")} : {data: dataLines.join("\n"), id};
};

/**
 * Reads a fetch response body as server-sent events, tolerating events split
 * across network chunks, CRLF line endings, and comment lines. Resolves when the
 * stream ends or `signal` aborts (the reader is cancelled on abort).
 */
export const readSseEvents = async ({
  body,
  onEvent,
  signal,
}: {
  body: ReadableStream<Uint8Array>;
  onEvent: (event: SseEvent) => void;
  signal?: AbortSignal;
}): Promise<void> => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pending = "";
  const cancel = (): void => {
    reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    cancel();
    return;
  }
  signal?.addEventListener("abort", cancel, {once: true});
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) {
        buffer += pending.replace(/\r\n?/g, "\n");
        pending = "";
        break;
      }
      // A trailing CR may be the first half of a CRLF split across chunks; hold
      // it back until the next chunk so it is not read as a lone line ending.
      pending += decoder.decode(value, {stream: true});
      const held = pending.endsWith("\r") ? "\r" : "";
      buffer += pending.slice(0, pending.length - held.length).replace(/\r\n?/g, "\n");
      pending = held;
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = parseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (event) {
          onEvent(event);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } catch (error) {
    if (!signal?.aborted) {
      throw error;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
};
