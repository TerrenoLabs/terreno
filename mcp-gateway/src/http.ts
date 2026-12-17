import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {logger, type MCPToolDefinition, type MCPToolResult} from "@terreno/api";

export interface Upstream {
  url: string;
  tool: string;
  bearer: () => string | Promise<string>;
}

const unavailable = (): MCPToolResult => ({
  content: [{text: "Upstream unavailable", type: "text"}],
  isError: true,
});

const DEADLINE_MS = 10000;

export const createForwarder = (
  {url, tool, bearer}: Upstream,
  deadlineMs: number = DEADLINE_MS
): MCPToolDefinition["handler"] => {
  const endpoint = new URL(url);
  const local =
    endpoint.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
  if (
    (!local && endpoint.protocol !== "https:") ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !tool.trim()
  ) {
    throw new Error("Invalid gateway upstream");
  }
  return async (args) => {
    const client = new Client({name: "terreno-mcp-gateway", version: "1.0.0"});
    const signal = AbortSignal.timeout(deadlineMs);
    // One deadline covers credential resolution and every upstream round trip, including calls the SDK sends without a signal.
    const expired = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("deadline")), {once: true});
    });
    expired.catch(() => undefined);
    const run = async (): Promise<MCPToolResult> => {
      const token = await bearer();
      if (!token.trim()) {
        return unavailable();
      }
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
      const result = await client.callTool({arguments: args, name: tool}, {signal});
      if (result.isError || !result.content?.length) {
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
    };
    try {
      const result = await Promise.race([run(), expired]);
      if (result.isError) {
        logger.warn("MCP gateway rejected upstream credentials or response", {tool});
      }
      return result;
    } catch {
      logger.warn("MCP gateway upstream request failed", {timedOut: signal.aborted, tool});
      return unavailable();
    } finally {
      try {
        await client.close();
      } catch {
        // Closing is best effort; the caller already has its result.
      }
    }
  };
};
