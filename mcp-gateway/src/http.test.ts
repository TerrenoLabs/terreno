import {afterAll, describe, expect, it} from "bun:test";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {z} from "zod";
import {createForwarder} from "./http";
import {discoverGatewayGrants} from "./index";

const unavailable = {
  content: [{text: "Upstream unavailable", type: "text" as const}],
  isError: true,
};
const servers: ReturnType<typeof Bun.serve>[] = [];

const serve = (register: (server: McpServer) => void, delayMs = 0): string => {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({name: "upstream", version: "1"});
      register(server);
      return server;
    },
    {legacy: "stateless"}
  );
  const listener = Bun.serve({
    fetch: async (request) => {
      if (delayMs) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return handler.fetch(request);
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  servers.push(listener);
  return listener.url.href;
};
const forward = (
  url: string,
  bearer: (signal: AbortSignal) => string | Promise<string> = () => "token",
  ms?: number
) => createForwarder({bearer, tool: "probe", url}, ms);

afterAll(() => {
  for (const listener of servers) {
    listener.stop(true);
  }
});

describe("gateway forwarder", () => {
  it("accepts bracketed IPv6 loopback and rejects other plaintext IPv6 endpoints", () => {
    expect(forward("http://[::1]:4000/mcp")).toBeFunction();
    expect(() => forward("http://[2001:db8::1]/mcp")).toThrow("Invalid gateway upstream");
  });

  it("discovers the whole catalog and only classifies trusted names as reads", async () => {
    const url = serve((server) => {
      for (const name of ["lookup", "rename", "relay"]) {
        server.registerTool(
          name,
          {annotations: {readOnlyHint: true}, inputSchema: z.strictObject({id: z.string()})},
          async () => ({content: []})
        );
      }
    });
    const grants = await discoverGatewayGrants({
      bearer: () => "token",
      excludeTools: ["relay"],
      prefix: "team_",
      readOnlyTools: ["lookup", "relay"],
      url,
    });
    expect(grants.map(({scope, access}) => [scope, access])).toEqual([
      ["tool.team_lookup", "read"],
      ["tool.team_rename", "write"],
    ]);
    expect(grants[1].tools[0].upstream.tool).toBe("rename");
    expect(() => createForwarder({bearer: () => "token", tool: " ", url})).toThrow();
  });
  it("retries discovery on loopback HTTP and forwards the discovered tool once", async () => {
    let attempts = 0;
    let calls = 0;
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => {
        calls++;
        return {content: []};
      })
    );
    expect(url).toStartWith("http://127.0.0.1:");
    const [grant] = await discoverGatewayGrants({
      bearer: () => {
        if (++attempts < 3) {
          throw new Error("not ready");
        }
        return "token";
      },
      prefix: "amoeba_",
      retry: {attempts: 3, initialDelayMs: 1},
      url,
    });
    expect(attempts).toBe(3);
    expect(grant.scope).toBe("tool.amoeba_probe");
    expect(await createForwarder(grant.tools[0].upstream)({})).toEqual({content: []});
    expect(calls).toBe(1);
  });

  it("bounds discovery retries and rejects remote HTTP before reading credentials", async () => {
    let attempts = 0;
    const options = {
      bearer: () => {
        attempts++;
        throw new Error("not ready");
      },
      url: "http://localhost/mcp",
    };
    await expect(
      discoverGatewayGrants({
        ...options,
        retry: {attempts: 2, initialDelayMs: 30000},
        url: "http://example.com/mcp",
      })
    ).rejects.toThrow("Invalid gateway upstream");
    await expect(
      discoverGatewayGrants({...options, retry: {attempts: 9, initialDelayMs: 1}})
    ).rejects.toThrow("Invalid discovery");
    expect(attempts).toBe(0);
    await expect(
      discoverGatewayGrants({...options, retry: {attempts: 2, initialDelayMs: 1}})
    ).rejects.toThrow("not ready");
    expect(attempts).toBe(2);
    await expect(discoverGatewayGrants(options)).rejects.toThrow("not ready");
    expect(attempts).toBe(3);
  });

  it("accepts successful empty write responses", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({content: []}))
    );
    expect(await forward(url)({})).toEqual({content: []});
  });

  it("follows tools/list cursors across all pages", async () => {
    const listener = Bun.serve({
      fetch: async (request: Request) => {
        if (request.method !== "POST") {
          return new Response(null, {status: 405});
        }
        const {id, method, params} = (await request.json()) as {
          id?: number;
          method: string;
          params?: {cursor?: string; protocolVersion: string};
        };
        if (id === undefined) {
          return new Response(null, {status: 202});
        }
        const result =
          method === "initialize"
            ? {
                capabilities: {tools: {}},
                protocolVersion: params?.protocolVersion,
                serverInfo: {name: "fixture", version: "1"},
              }
            : {
                nextCursor: !params?.cursor ? "more" : undefined,
                tools: [{inputSchema: {type: "object"}, name: params?.cursor ? "second" : "first"}],
              };
        return Response.json({id, jsonrpc: "2.0", result});
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    servers.push(listener);
    const upstream = {bearer: () => "token", url: listener.url.href};
    expect((await discoverGatewayGrants(upstream)).map((grant) => grant.label)).toEqual([
      "first",
      "second",
    ]);
  });

  it("returns text from a healthy upstream", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
        content: [{text: "ok", type: "text"}],
      }))
    );
    expect(await forward(url)({})).toEqual({content: [{text: "ok", type: "text"}]});
  });
  it("hides an upstream error result", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
        content: [{text: "secret detail", type: "text"}],
        isError: true,
      }))
    );
    expect(await forward(url)({})).toEqual(unavailable);
  });
  it("rejects non-text content", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
        content: [{data: "AAAA", mimeType: "image/png", type: "image"}],
      }))
    );
    expect(await forward(url)({})).toEqual(unavailable);
  });
  it("rejects output over one MiB", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
        content: [{text: "x".repeat(1024 * 1024 + 1), type: "text"}],
      }))
    );
    expect(await forward(url)({})).toEqual(unavailable);
  });
  it("returns the generic result when the upstream is down", async () => {
    expect(await forward("http://127.0.0.1:1/")({})).toEqual(unavailable);
  });
  it("does not call upstream with an empty bearer", async () => {
    let hits = 0;
    const listener = Bun.serve({
      fetch: () => {
        hits += 1;
        return new Response(null, {status: 500});
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    servers.push(listener);
    expect(await forward(listener.url.href, () => "  ")({})).toEqual(unavailable);
    expect(hits).toBe(0);
  });
  it("stops waiting at the deadline for a stalled upstream", async () => {
    const url = serve(
      (server) =>
        server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
          content: [{text: "late", type: "text"}],
        })),
      2000
    );
    const started = Date.now();
    expect(await forward(url, () => "token", 150)({})).toEqual(unavailable);
    expect(Date.now() - started).toBeLessThan(1500);
  });
  it("applies the deadline to a stalled credential lookup", async () => {
    const url = serve((server) =>
      server.registerTool("probe", {inputSchema: z.strictObject({})}, async () => ({
        content: [{text: "ok", type: "text"}],
      }))
    );
    const started = Date.now();
    let canceled = false;
    const stalled = (signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            canceled = true;
            reject(signal.reason);
          },
          {once: true}
        );
      });
    expect(await forward(url, stalled, 150)({})).toEqual(unavailable);
    expect(canceled).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
