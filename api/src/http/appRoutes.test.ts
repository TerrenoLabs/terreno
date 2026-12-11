import {afterEach, describe, expect, it} from "bun:test";
import type {BetterAuthInstance} from "../betterAuthSetup";
import {getMCPCustomTools, registerMCPTool} from "../mcp/registry";
import {UserModel} from "../tests";
import {z} from "../zodOpenApi";
import {
  betterAuthFetchRoutes,
  mcpFetchRoutes,
  meFetchRoutes,
  openApiFetchRoutes,
} from "./appRoutes";
import {toFetch} from "./toFetch";

describe("meFetchRoutes", () => {
  it("answers GET and PATCH /auth/me with 401 when no user is signed in", async () => {
    const [read, update] = meFetchRoutes({userModel: UserModel as never}).routes;
    expect([read.method, read.path, update.method, update.path]).toEqual([
      "GET",
      "/auth/me",
      "PATCH",
      "/auth/me",
    ]);

    const input = {body: {name: "x"}, headers: {}, params: {}, url: "/auth/me", user: undefined};
    const readReply = (await read.handle(input)) as {status?: number};
    const updateReply = (await update.handle(input)) as {status?: number};

    expect(readReply.status).toBe(401);
    expect(updateReply.status).toBe(401);
  });
});

describe("openApiFetchRoutes served through toFetch", () => {
  it("answers the document with an ETag, then 304 for a matching If-None-Match", async () => {
    const table = openApiFetchRoutes(() => ({info: {title: "Spec"}, openapi: "3.0.0"}));
    const handler = toFetch(table);

    const first = await handler(new Request("http://localhost/openapi.json"));
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("application/json");
    expect(await first.json()).toEqual({info: {title: "Spec"}, openapi: "3.0.0"});
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);

    const repeat = await handler(
      new Request("http://localhost/openapi.json", {headers: {"if-none-match": etag as string}})
    );
    expect(repeat.status).toBe(304);
    expect(repeat.headers.get("etag")).toBe(etag);

    const stale = await handler(
      new Request("http://localhost/openapi.json", {headers: {"if-none-match": '"stale"'}})
    );
    expect(stale.status).toBe(200);
  });

  it("leaves the JSON handle inert because the raw handler owns the response", async () => {
    const [route] = openApiFetchRoutes(() => ({})).routes;
    expect(route.raw).toBeDefined();
    expect(await route.handle({headers: {}, params: {}, url: "/", user: undefined})).toBe(
      undefined
    );
  });
});

describe("betterAuthFetchRoutes served through toFetch", () => {
  it("hands every method under the base path to the Better Auth handler", async () => {
    const seen: string[] = [];
    const auth = {
      handler: async (request: Request): Promise<Response> => {
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response(JSON.stringify({ok: true}), {
          headers: {"content-type": "application/json"},
          status: 200,
        });
      },
    } as unknown as BetterAuthInstance;
    const table = betterAuthFetchRoutes({auth, basePath: "/api/auth"});
    const handler = toFetch(table);

    const get = await handler(new Request("http://localhost/api/auth/session"));
    expect(get.status).toBe(200);
    const post = await handler(
      new Request("http://localhost/api/auth/sign-in/email", {body: "{}", method: "POST"})
    );
    expect(await post.json()).toEqual({ok: true});
    expect(seen).toEqual(["GET /api/auth/session", "POST /api/auth/sign-in/email"]);

    const [route] = table.routes;
    expect(await route.handle({headers: {}, params: {}, url: "/", user: undefined})).toBe(
      undefined
    );
  });
});

describe("mcpFetchRoutes", () => {
  const TOOL_NAME = "app_routes_test_echo";
  const removeTool = (): void => {
    const tools = getMCPCustomTools();
    const index = tools.findIndex((tool) => tool.name === TOOL_NAME);
    if (index >= 0) {
      tools.splice(index, 1);
    }
  };
  const listTools = (): Request =>
    new Request("http://localhost/mcp", {
      body: JSON.stringify({id: 1, jsonrpc: "2.0", method: "tools/list"}),
      headers: {accept: "application/json, text/event-stream", "content-type": "application/json"},
      method: "POST",
    });

  afterEach(removeTool);

  it("mounts /mcp for every method with an inert JSON handle", async () => {
    const [route] = mcpFetchRoutes({userModel: UserModel as never}).routes;
    expect(route.method).toBe("ALL");
    expect(route.path).toBe("/mcp");
    expect(route.raw).toBeDefined();
    expect(await route.handle({headers: {}, params: {}, url: "/", user: undefined})).toBe(
      undefined
    );
  });

  it("refuses an anonymous caller when auth is required and a tool is registered", async () => {
    registerMCPTool({
      access: "read",
      description: "Echoes its input",
      handler: async () => ({content: [{text: "echo", type: "text"}]}),
      name: TOOL_NAME,
      zodSchema: z.object({}),
    });
    const table = mcpFetchRoutes({requireAuth: true, userModel: UserModel as never});
    const res = await toFetch(table)(listTools());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({status: 401, title: "Authentication required"});
  });
});
