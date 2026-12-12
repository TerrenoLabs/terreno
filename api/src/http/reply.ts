import type {Response as ExpressResponse} from "express";
import {APIError, isAPIError} from "../errors";
import {logger} from "../logger";

/**
 * `sse` and `ndjson` wrap each yielded value as JSON. `sse-raw` writes each yielded string as is,
 * for a stream that owns its frame layout (`id:`, `event:`, comments).
 */
export type StreamFormat = "sse" | "ndjson" | "sse-raw";

const REPLY_BRAND = Symbol.for("terreno.http.reply");
const MULTIPART_BRAND = Symbol.for("terreno.http.multipart");

interface ReplyBase {
  [REPLY_BRAND]: true;
}

export interface JsonReply extends ReplyBase {
  body: unknown;
  headers: Record<string, string>;
  kind: "json";
  /** Leave the body exactly as given: no `requestId` field (the header still carries it). */
  omitRequestId?: boolean;
  status: number;
}

export interface StreamReply extends ReplyBase {
  format: StreamFormat;
  iterable: AsyncIterable<unknown>;
  kind: "stream";
}

export interface RedirectReply extends ReplyBase {
  /** Headers sent with the redirect, such as `cache-control`. */
  headers?: Record<string, string>;
  kind: "redirect";
  status: number;
  url: string;
}

export interface FileReply extends ReplyBase {
  /** Bytes sent whole, or chunks sent as they arrive with no `content-length` of their own. */
  body: Uint8Array | string | AsyncIterable<Uint8Array>;
  contentType: string;
  filename: string;
  /** Headers that replace the defaults, such as a plain `content-disposition` or `content-length`. */
  headers?: Record<string, string>;
  kind: "file";
  /** Defaults to 200. A page or plain-text answer served with `file` can carry its own status. */
  status?: number;
}

export type HandlerReply = JsonReply | StreamReply | RedirectReply | FileReply;

/** A body spec: the route reads a `multipart/form-data` request into `ctx.files`. */
export interface MultipartBody {
  [MULTIPART_BRAND]: true;
  maxBytes: number;
  /** A request that is not multipart reaches the handler with no files instead of a 400. */
  optional?: boolean;
}

export interface UploadedFile {
  /** The form field name. */
  field: string;
  file: File;
  name: string;
  size: number;
  type: string;
}

export interface ParsedMultipart {
  fields: Record<string, string>;
  files: UploadedFile[];
}

/** Sends `body` as JSON with an explicit status and headers. */
export const reply = (
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
  {omitRequestId}: {omitRequestId?: boolean} = {}
): JsonReply => ({
  [REPLY_BRAND]: true,
  body,
  headers,
  kind: "json",
  ...(omitRequestId ? {omitRequestId} : {}),
  status,
});

/** Streams each yielded value as a Server-Sent Events frame or an NDJSON line. */
export const stream = (
  iterable: AsyncIterable<unknown>,
  {format}: {format: StreamFormat}
): StreamReply => ({[REPLY_BRAND]: true, format, iterable, kind: "stream"});

export const redirect = (
  url: string,
  status = 302,
  headers?: Record<string, string>
): RedirectReply => ({
  [REPLY_BRAND]: true,
  headers,
  kind: "redirect",
  status,
  url,
});

export const file = ({
  body,
  contentType,
  filename,
  headers,
  status,
}: {
  body: Uint8Array | string | AsyncIterable<Uint8Array>;
  contentType: string;
  filename: string;
  headers?: Record<string, string>;
  status?: number;
}): FileReply => ({
  [REPLY_BRAND]: true,
  body,
  contentType,
  filename,
  headers,
  kind: "file",
  status,
});

export const multipart = ({
  maxBytes,
  optional,
}: {
  maxBytes: number;
  optional?: boolean;
}): MultipartBody => ({
  [MULTIPART_BRAND]: true,
  maxBytes,
  optional,
});

const isChunked = (body: FileReply["body"]): body is AsyncIterable<Uint8Array> => {
  return typeof body !== "string" && Symbol.asyncIterator in body;
};

const chunksToStream = (chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> => {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    cancel: async () => {
      await iterator.return?.();
    },
    pull: async (controller) => {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
  });
};

export const isReply = (value: unknown): value is HandlerReply => {
  return typeof value === "object" && value !== null && REPLY_BRAND in value;
};

export const isMultipartBody = (value: unknown): value is MultipartBody => {
  return typeof value === "object" && value !== null && MULTIPART_BRAND in value;
};

const payloadTooLarge = (maxBytes: number): APIError =>
  new APIError({
    code: "payload-too-large",
    detail: `The upload is larger than ${maxBytes} bytes`,
    status: 413,
    title: "Upload too large",
  });

const frame = (format: StreamFormat, value: unknown): string => {
  if (format === "sse-raw") {
    return String(value);
  }
  const json = JSON.stringify(value);
  return format === "sse" ? `data: ${json}\n\n` : `${json}\n`;
};

const streamHeaders = (format: StreamFormat): Record<string, string> => {
  if (format === "sse-raw") {
    return {
      "cache-control": "no-cache, no-transform",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    };
  }
  return {
    "cache-control": "no-cache",
    "content-type": format === "sse" ? "text/event-stream" : "application/x-ndjson",
  };
};

const contentDisposition = (filename: string): string => {
  const safe = filename.replace(/["\\\r\n]/g, "_");
  return `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
};

/** Renders a handler reply as a standard `Response`. */
export const replyToResponse = (
  value: HandlerReply,
  baseHeaders: Record<string, string>
): Response => {
  switch (value.kind) {
    case "json": {
      const headers = {...baseHeaders, ...value.headers};
      if (value.body === undefined) {
        return new Response(null, {headers, status: value.status});
      }
      return new Response(JSON.stringify(value.body), {
        headers: {"content-type": "application/json", ...headers},
        status: value.status,
      });
    }
    case "redirect":
      return new Response(null, {
        headers: {...baseHeaders, ...value.headers, location: value.url},
        status: value.status,
      });
    case "file":
      return new Response(
        isChunked(value.body) ? chunksToStream(value.body) : (value.body as unknown as ArrayBuffer),
        {
          headers: {
            ...baseHeaders,
            "content-disposition": contentDisposition(value.filename),
            "content-type": value.contentType,
            ...value.headers,
          },
          status: value.status ?? 200,
        }
      );
    case "stream": {
      const iterator = value.iterable[Symbol.asyncIterator]();
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        // A client disconnect cancels the stream; tell the generator to stop.
        cancel: async () => {
          await iterator.return?.();
        },
        pull: async (controller) => {
          try {
            const next = await iterator.next();
            if (next.done) {
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode(frame(value.format, next.value)));
          } catch (error) {
            controller.error(error);
          }
        },
      });
      return new Response(body, {
        headers: {...baseHeaders, ...streamHeaders(value.format)},
        status: 200,
      });
    }
  }
};

/** Writes a handler reply to an Express response. */
export const sendReplyToExpress = async (
  value: HandlerReply,
  res: ExpressResponse
): Promise<void> => {
  switch (value.kind) {
    case "json":
      res.set(value.headers);
      if (value.body === undefined) {
        res.status(value.status).end();
        return;
      }
      res.status(value.status).json(value.body);
      return;
    case "redirect":
      res.set(value.headers ?? {});
      res.redirect(value.status, value.url);
      return;
    case "file":
      res.status(value.status ?? 200);
      res.set({
        "content-disposition": contentDisposition(value.filename),
        "content-type": value.contentType,
        ...value.headers,
      });
      if (!isChunked(value.body)) {
        res.end(typeof value.body === "string" ? value.body : Buffer.from(value.body));
        return;
      }
      try {
        for await (const chunk of value.body) {
          res.write(chunk);
        }
        res.end();
      } catch (error) {
        // The headers are out, so the status cannot change: cut the response short.
        res.destroy(error instanceof Error ? error : undefined);
      }
      return;
    case "stream": {
      const iterator = value.iterable[Symbol.asyncIterator]();
      let isClosed = res.destroyed;
      if (isClosed) {
        // The client left before the stream began; `close` has already fired.
        await iterator.return?.();
        return;
      }
      // A client disconnect before the stream ends tells the generator to stop.
      res.on("close", () => {
        if (!res.writableFinished) {
          isClosed = true;
          void iterator.return?.();
        }
      });
      res.status(200);
      res.set(streamHeaders(value.format));
      res.flushHeaders();
      try {
        while (!isClosed) {
          const next = await iterator.next();
          if (next.done || isClosed) {
            break;
          }
          res.write(frame(value.format, next.value));
        }
      } catch (error) {
        // Headers are out, so a failure can only be reported as a last frame.
        logger.error("Stream reply failed", {
          // The log keeps the real message for debugging; only the client frame is generic.
          error: error instanceof Error ? error.message : String(error),
        });
        if (!isClosed && value.format !== "sse-raw") {
          try {
            res.write(
              frame(value.format, {error: isAPIError(error) ? error.title : "Stream failed"})
            );
          } catch {
            // The connection is already gone.
          }
        }
      }
      if (!isClosed) {
        res.end();
      }
    }
  }
};

const readLimited = async ({
  maxBytes,
  stream: source,
}: {
  maxBytes: number;
  stream: ReadableStream<Uint8Array> | null;
}): Promise<Uint8Array> => {
  if (!source) {
    return new Uint8Array();
  }
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw payloadTooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

/**
 * Reads a `multipart/form-data` request. Rejects a non-multipart content type with 400 (unless
 * `optional`, which reads it as no fields and no files) and a body over `maxBytes` with 413,
 * before parsing the form.
 */
export const parseMultipartRequest = async ({
  maxBytes,
  optional,
  request,
}: {
  maxBytes: number;
  optional?: boolean;
  request: Request;
}): Promise<ParsedMultipart> => {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    if (optional) {
      return {fields: {}, files: []};
    }
    // A request with no body at all is an upload with no file; the route says so itself.
    const body = await readLimited({maxBytes, stream: request.body});
    if (body.byteLength === 0) {
      return {fields: {}, files: []};
    }
    throw new APIError({
      code: "multipart-required",
      detail: "Send the body as multipart/form-data",
      status: 400,
      title: "Expected a multipart upload",
    });
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw payloadTooLarge(maxBytes);
  }
  const bytes = await readLimited({maxBytes, stream: request.body});
  let form: Awaited<ReturnType<Response["formData"]>>;
  try {
    form = await new Response(bytes as unknown as ArrayBuffer, {
      headers: {"content-type": contentType},
    }).formData();
  } catch (error) {
    throw new APIError({
      cause: error,
      code: "multipart-invalid",
      status: 400,
      title: "Malformed multipart body",
    });
  }
  const fields: Record<string, string> = {};
  const files: UploadedFile[] = [];
  form.forEach((entry, field) => {
    if (typeof entry === "string") {
      fields[field] = entry;
      return;
    }
    files.push({field, file: entry, name: entry.name, size: entry.size, type: entry.type});
  });
  return {fields, files};
};
