import {afterAll, describe, expect, it} from "bun:test";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {z} from "zod";
import {createForwarder} from "./http";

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
  bearer: () => string | Promise<string> = () => "token",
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
    const stalled = () => new Promise<string>(() => undefined);
    expect(await forward(url, stalled, 150)({})).toEqual(unavailable);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
