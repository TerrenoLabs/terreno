import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import type {MCPToolDefinition, MCPToolResult} from "@terreno/api";

export interface Upstream {
  url: string;
  tool: string;
  bearer: () => string | Promise<string>;
}

const unavailable = (): MCPToolResult => ({
  content: [{text: "Upstream unavailable", type: "text"}],
  isError: true,
});

export const createForwarder = ({url, tool, bearer}: Upstream): MCPToolDefinition["handler"] => {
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
    const signal = AbortSignal.timeout(10000);
    try {
      const token = await bearer();
      if (!token.trim()) {
        return unavailable();
      }
      const transport = new StreamableHTTPClientTransport(endpoint, {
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
    } catch {
      return unavailable();
    } finally {
      await client.close().catch(() => undefined);
    }
  };
};
