import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {logger, type MCPToolDefinition, type MCPToolResult} from "@terreno/api";

export interface Upstream {
  url: string;
  tool: string;
  bearer: (signal: AbortSignal) => string | Promise<string>;
  /**
   * Identifies the credential behind `bearer`. When set it is part of the grant's wire scope, so
   * a rotated or replaced credential requires new consent. Admin-managed connections set it.
   */
  credentialRevision?: string;
}

const unavailable = (): MCPToolResult => ({
  content: [{text: "Upstream unavailable", type: "text"}],
  isError: true,
});

const DEADLINE_MS = 10000;

export type UpstreamConnection = Omit<Upstream, "tool" | "credentialRevision">;

export const upstreamEndpoint = (url: string): URL => {
  const endpoint = new URL(url);
  const local =
    endpoint.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
  if (
    (!local && endpoint.protocol !== "https:") ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Invalid gateway upstream");
  }
  return endpoint;
};

export const withUpstream = async <T>(
  {url, bearer}: UpstreamConnection,
  run: (client: Client, signal: AbortSignal) => Promise<T>,
  deadlineMs = DEADLINE_MS
): Promise<T> => {
  const endpoint = upstreamEndpoint(url);
  const client = new Client({name: "terreno-mcp-gateway", version: "1.0.0"});
  const signal = AbortSignal.timeout(deadlineMs);
  // One deadline covers credential resolution and every upstream round trip, including calls the SDK sends without a signal.
  const expired = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("deadline")), {once: true});
  });
  expired.catch(() => undefined);
  const connect = async (): Promise<T> => {
    const token = await bearer(signal);
    if (!token.trim()) {
      throw new Error("Missing upstream credential");
    }
    signal.throwIfAborted();
    const transport = new StreamableHTTPClientTransport(endpoint, {
      reconnectionOptions: {
        initialReconnectionDelay: 1,
        maxReconnectionDelay: 1,
        maxRetries: 0,
        reconnectionDelayGrowFactor: 1,
      },
      requestInit: {headers: {authorization: `Bearer ${token}`}, redirect: "error"},
    });
    await client.connect(transport, {signal});
    return run(client, signal);
  };
  try {
    return await Promise.race([connect(), expired]);
  } finally {
    try {
      await client.close();
    } catch {
      // Closing is best effort; the caller already has its result.
    }
  }
};

export const createForwarder = (
  upstream: Upstream,
  deadlineMs = DEADLINE_MS
): MCPToolDefinition["handler"] => {
  const {tool} = upstream;
  upstreamEndpoint(upstream.url);
  if (!tool.trim()) {
    throw new Error("Invalid gateway upstream");
  }
  return async (args) => {
    try {
      const response = await withUpstream(
        upstream,
        async (client, signal): Promise<MCPToolResult> => {
          const result = await client.callTool({arguments: args, name: tool}, {signal});
          if (result.isError || !result.content) {
            return unavailable();
          }
          const content: MCPToolResult["content"] = [];
          let bytes = 0;
          for (const part of result.content) {
            if (part.type !== "text") {
              return unavailable();
            }
            bytes += Buffer.byteLength(part.text);
            if (bytes > 1024 * 1024) {
              return unavailable();
            }
            content.push({text: part.text, type: "text"});
          }
          return {content};
        },
        deadlineMs
      );
      if (response.isError) {
        logger.warn("MCP gateway rejected upstream response", {tool});
      }
      return response;
    } catch (error) {
      logger.warn("MCP gateway upstream request failed", {
        timedOut: error instanceof Error && error.message === "deadline",
        tool,
      });
      return unavailable();
    }
  };
};
