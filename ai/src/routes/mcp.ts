import {APIError, createOpenApiBuilder, defineRoutes, Permissions} from "@terreno/api";
import type express from "express";

import {mountObservabilityRoutes} from "../observability/routes/observabilityRouteAccess";
import type {McpRouteOptions} from "../types";

const assertAdmin = (user: unknown): void => {
  if (!(user as {admin?: boolean} | undefined)?.admin) {
    throw new APIError({status: 403, title: "Admin access required"});
  }
};

export const addMcpRoutes = (router: express.Router, options: McpRouteOptions): void => {
  const {mcpService} = options;

  const table = defineRoutes("/mcp", {
    "GET /servers": {
      handler: ({user}) => {
        assertAdmin(user);
        return mcpService.getServerStatus();
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "GET /tools": {
      handler: async () => {
        const tools = await mcpService.getTools();
        const toolList = Object.entries(tools).map(([name, tool]) => {
          const t = tool as {description?: string; parameters?: unknown};
          return {description: t.description, name, parameters: t.parameters};
        });
        return toolList;
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /servers/:name/reconnect": {
      handler: async ({params, user}) => {
        assertAdmin(user);
        const connected = await mcpService.reconnectServer(params.name);
        return {connected, name: params.name};
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  const openApi = (): ReturnType<typeof createOpenApiBuilder> =>
    createOpenApiBuilder(options.openApiOptions ?? {}).withTags(["mcp"]);
  mountObservabilityRoutes(router, table, [], {
    "GET /mcp/servers": openApi()
      .withSummary("List MCP servers and their status")
      .withArrayResponse(200, {connected: {type: "boolean"}, name: {type: "string"}})
      .build(),
    "GET /mcp/tools": openApi()
      .withSummary("List available MCP tools")
      .withResponse(200, {tools: {items: {type: "object"}, type: "array"}})
      .build(),
    "POST /mcp/servers/:name/reconnect": openApi()
      .withSummary("Reconnect an MCP server")
      .withPathParameter("name", {type: "string"})
      .withResponse(200, {connected: {type: "boolean"}, name: {type: "string"}})
      .build(),
  });
};
