/**
 * Loopback stand-in for the private infra MCP backend, started beside the example backend by
 * playwright.config.ts when GATEWAY_FIXTURE=1. It serves the search tools and one write tool the
 * example gateway exposes and answers only the fixture bearer, so no vendor credential is involved.
 */
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {z} from "zod";

export const GATEWAY_FIXTURE_PORT = Number(process.env.GATEWAY_FIXTURE_PORT ?? 4317);
export const GATEWAY_FIXTURE_BEARER = "fixture-upstream-token";

const TOOLS = [
  "gcp_query_logs",
  "sentry_search_issues",
  "gcp_query_metrics",
  "gcp_list_error_groups",
  "gcp_list_cloud_run_services",
  "vercel_list_deployments",
  "expo_list_builds",
];

const handler = createMcpHandler(
  (): McpServer => {
    const server = new McpServer({name: "gateway-fixture-upstream", version: "1.0.0"});
    for (const name of TOOLS) {
      server.registerTool(
        name,
        {inputSchema: z.strictObject({query: z.string()})},
        async (): Promise<{content: {text: string; type: "text"}[]}> => ({
          content: [{text: `fixture result from ${name}`, type: "text"}],
        })
      );
    }
    server.registerTool(
      "save_note",
      {inputSchema: z.strictObject({text: z.string()})},
      async ({text}) => ({
        content: [{text: `Saved ${text}`, type: "text"}],
      })
    );
    return server;
  },
  {legacy: "stateless"}
);

if (import.meta.main) {
  Bun.serve({
    fetch: async (request: Request): Promise<Response> => {
      if (new URL(request.url).pathname === "/health") {
        return new Response("ok");
      }
      if (request.headers.get("authorization") !== `Bearer ${GATEWAY_FIXTURE_BEARER}`) {
        return new Response(null, {status: 401});
      }
      return handler.fetch(request);
    },
    hostname: "127.0.0.1",
    port: GATEWAY_FIXTURE_PORT,
  });
}
