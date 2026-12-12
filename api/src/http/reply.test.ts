import {afterAll, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import http from "node:http";
import express from "express";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";
import {modelRouter} from "../api";
import {generateTokens} from "../auth";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {defineRoutes} from "./defineRoutes";
import {file, multipart, redirect, reply, stream} from "./reply";
import {toExpress} from "./toExpress";
import {toFetch} from "./toFetch";

interface ReplyDoc {
  name: string;
}
const replySchema = new Schema<ReplyDoc>({
  name: {description: "Name", type: String},
});
const ReplyModel =
  (mongoose.models.ReplyHelperDoc as mongoose.Model<ReplyDoc> | undefined) ??
  model<ReplyDoc>("ReplyHelperDoc", replySchema);

const aborted: {returned: Promise<void>; markReturned: () => void} = (() => {
  let markReturned: () => void = () => {};
  const returned = new Promise<void>((resolve) => {
    markReturned = resolve;
  });
  return {markReturned, returned};
})();

const threeEvents = async function* (): AsyncGenerator<{n: number}> {
  yield {n: 1};
  yield {n: 2};
  yield {n: 3};
};

const twoChunks = async function* (): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode("a,b\n");
  yield new TextEncoder().encode("1,2\n");
};

// Yields forever and records when the consumer's disconnect calls return().
const endlessEvents = (): AsyncIterable<{n: number}> => ({
  [Symbol.asyncIterator]: () => {
    let n = 0;
    return {
      next: async (): Promise<IteratorResult<{n: number}>> => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        n += 1;
        return {done: false, value: {n}};
      },
      return: async (): Promise<IteratorResult<{n: number}>> => {
        aborted.markReturned();
        return {done: true, value: undefined};
      },
    };
  },
});

const routes = defineRoutes("/replies", {
  "GET /download": {
    handler: async () =>
      file({
        body: new TextEncoder().encode("a,b\n1,2\n"),
        contentType: "text/csv",
        filename: "report.csv",
      }),
    permissions: [Permissions.IsAny],
  },
  "GET /download-chunked": {
    handler: async () => file({body: twoChunks(), contentType: "text/csv", filename: "report.csv"}),
    permissions: [Permissions.IsAny],
  },
  "GET /endless": {
    handler: async () => stream(endlessEvents(), {format: "sse"}),
    permissions: [Permissions.IsAny],
  },
  "GET /go": {
    handler: async () => redirect("/x"),
    permissions: [Permissions.IsAny],
  },
  "GET /moved": {
    handler: async () => redirect("/y", 301),
    permissions: [Permissions.IsAny],
  },
  "GET /ndjson": {
    handler: async () => stream(threeEvents(), {format: "ndjson"}),
    permissions: [Permissions.IsAny],
  },
  "GET /sse": {
    handler: async () => stream(threeEvents(), {format: "sse"}),
    permissions: [Permissions.IsAny],
  },
  "GET /teapot": {
    handler: async () => reply(418, {tea: true}, {"x-brew": "oolong"}),
    permissions: [Permissions.IsAny],
  },
  "POST /optional-upload": {
    body: multipart({maxBytes: 1024, optional: true}),
    handler: async (ctx) => {
      const files = (ctx as unknown as {files: unknown[]}).files;
      return {count: files.length};
    },
    permissions: [Permissions.IsAny],
  },
  "POST /upload": {
    body: multipart({maxBytes: 1024}),
    handler: async (ctx) => {
      const files = (ctx as unknown as {files: {name: string; size: number}[]}).files;
      return {name: files[0].name, size: files[0].size};
    },
    permissions: [Permissions.IsAny],
  },
});

const readText = async (res: Response): Promise<string> => res.text();

// Success bodies carry the request id, as they do under TerrenoApp's Express stack.
const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => {
  const {requestId: _requestId, ...rest} = body;
  return rest;
};

describe("replies over toFetch", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;

  beforeAll(() => {
    server = Bun.serve({fetch: toFetch(routes), port: 0});
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.stop(true);
  });

  it("streams 3 SSE frames as `data: <json>` and then closes", async () => {
    const res = await fetch(`${baseUrl}/replies/sse`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await readText(res)).toBe('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n');
  });

  it("streams ndjson as one JSON line per event", async () => {
    const res = await fetch(`${baseUrl}/replies/ndjson`);
    expect(res.headers.get("content-type")).toContain("ndjson");
    expect(await readText(res)).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
  });

  it("calls the iterator's return() when the client aborts mid-stream", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/replies/endless`, {signal: controller.signal});
    const reader = res.body?.getReader();
    await reader?.read();
    controller.abort();
    const outcome = await Promise.race([
      aborted.returned.then(() => "returned"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
    ]);
    expect(outcome).toBe("returned");
  });

  it("redirects with 302 and Location by default", async () => {
    const res = await fetch(`${baseUrl}/replies/go`, {redirect: "manual"});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/x");
  });

  it("redirects with an explicit status", async () => {
    const res = await fetch(`${baseUrl}/replies/moved`, {redirect: "manual"});
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/y");
  });

  it("sends a file with content type and Content-Disposition filename", async () => {
    const res = await fetch(`${baseUrl}/replies/download`);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("report.csv");
    expect(await res.text()).toBe("a,b\n1,2\n");
  });

  it("sends a file given as chunks", async () => {
    const res = await toFetch(routes)(new Request("http://localhost/replies/download-chunked"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("a,b\n1,2\n");
  });

  it("sends a chunked file over Express with no content-length", async () => {
    const app = express();
    app.use(toExpress(routes));
    const res = await supertest(app).get("/replies/download-chunked").expect(200);
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.text).toBe("a,b\n1,2\n");
  });

  it("gives an optional multipart route no files for a non-multipart body", async () => {
    const res = await fetch(`${baseUrl}/replies/optional-upload`, {method: "POST"});
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {count: 0},
    });
  });

  it("reply() sets status, body, and headers", async () => {
    const res = await fetch(`${baseUrl}/replies/teapot`);
    expect(res.status).toBe(418);
    expect(res.headers.get("x-brew")).toBe("oolong");
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({tea: true});
  });

  it("gives the handler ctx.files for a multipart upload", async () => {
    const form = new FormData();
    form.append("doc", new File(["hello"], "hello.txt", {type: "text/plain"}));
    const res = await fetch(`${baseUrl}/replies/upload`, {body: form, method: "POST"});
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {name: "hello.txt", size: 5},
    });
  });

  it("rejects an upload over maxBytes with 413", async () => {
    const form = new FormData();
    form.append("doc", new File(["x".repeat(4096)], "big.txt", {type: "text/plain"}));
    const res = await fetch(`${baseUrl}/replies/upload`, {body: form, method: "POST"});
    expect(res.status).toBe(413);
  });

  it("rejects a non-multipart body on a multipart route with a 4xx", async () => {
    const res = await fetch(`${baseUrl}/replies/upload`, {
      body: JSON.stringify({a: 1}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

const replyRouter = modelRouter("/replydocs", ReplyModel, {
  collectionActions: {
    download: {
      handler: async () =>
        file({
          body: new TextEncoder().encode("a,b\n1,2\n"),
          contentType: "text/csv",
          filename: "report.csv",
        }),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
    },
    go: {
      handler: async () => redirect("/x"),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
    },
    sse: {
      handler: async () => stream(threeEvents(), {format: "sse"}),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
    },
    teapot: {
      handler: async () => reply(418, {tea: true}, {"x-brew": "oolong"}),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
    },
    upload: {
      body: multipart({maxBytes: 1024}),
      handler: async (ctx: unknown) => {
        const files = (ctx as {files: {name: string; size: number}[]}).files;
        return {name: files[0].name, size: files[0].size};
      },
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
    },
  } as never,
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsAuthenticated],
    update: [Permissions.IsAuthenticated],
  },
});

describe("replies over Express", () => {
  let agent: ReturnType<typeof supertest>;
  let token: string;

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    token = (await generateTokens(notAdmin)).token as string;
    agent = supertest(
      new TerrenoApp({skipListen: true, userModel: UserModel as never})
        .register(replyRouter)
        .build()
    );
  });

  it("streams 3 SSE frames and closes", async () => {
    const res = await agent
      .get("/replydocs/sse")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toBe('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n');
  });

  it("redirects with 302 and Location", async () => {
    const res = await agent
      .get("/replydocs/go")
      .set("Authorization", `Bearer ${token}`)
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/x");
  });

  it("sends a file with Content-Disposition filename", async () => {
    const res = await agent.get("/replydocs/download").set("Authorization", `Bearer ${token}`);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain("report.csv");
  });

  it("reply() sets status, body, and headers", async () => {
    const res = await agent.get("/replydocs/teapot").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(418);
    expect(res.headers["x-brew"]).toBe("oolong");
    // The Express error pipeline adds requestId to 4xx JSON bodies.
    expect(res.body).toMatchObject({tea: true});
  });

  it("gives the handler ctx.files for a multipart upload", async () => {
    const res = await agent
      .post("/replydocs/upload")
      .set("Authorization", `Bearer ${token}`)
      .attach("doc", Buffer.from("hello"), "hello.txt");
    expect(res.status).toBe(200);
    expect(res.body.data ?? res.body).toMatchObject({name: "hello.txt", size: 5});
  });

  it("rejects an upload over maxBytes with 413", async () => {
    const res = await agent
      .post("/replydocs/upload")
      .set("Authorization", `Bearer ${token}`)
      .attach("doc", Buffer.from("x".repeat(4096)), "big.txt");
    expect(res.status).toBe(413);
  });

  it("answers 413 for a chunked over-limit upload and keeps serving", async () => {
    const boundary = "----terrenoboundary";
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="doc"; filename="big.txt"\r\nContent-Type: text/plain\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    const server = http.createServer(
      new TerrenoApp({skipListen: true, userModel: UserModel as never})
        .register(replyRouter)
        .build()
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const {port} = server.address() as {port: number};
    try {
      // No Content-Length: Node sends the body chunked, so the size is unknown up front.
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Transfer-Encoding": "chunked",
            },
            host: "127.0.0.1",
            method: "POST",
            path: "/replydocs/upload",
            port,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.write(head);
        for (let i = 0; i < 8; i++) {
          req.write("x".repeat(1024));
        }
        req.end(tail);
      });
      expect(status).toBe(413);
      const next = await fetch(`http://127.0.0.1:${port}/replydocs/teapot`, {
        headers: {Authorization: `Bearer ${token}`},
      });
      expect(next.status).toBe(418);
    } finally {
      server.close();
    }
  });
});
