import {afterEach, describe, expect, it} from "bun:test";
import {type RouteTable, toFetch} from "@terreno/api";

import {AiApp} from "./aiApp";
import {HarnessApp} from "./harness/harnessApp";
import {createLocalObservabilityPlugin} from "./observability/local/localPlugin";
import {ObservabilityApp, resetObservabilityApp} from "./observability/observabilityApp";

// The AI plugins hand `toFetch` the route tables `register` mounts on Express.
const serve = (table: RouteTable): ((request: Request) => Promise<Response>) => {
  return toFetch(table, {rateLimit: false} as never);
};

const keys = (table: RouteTable): string[] => {
  return table.routes.map((route) => `${route.method} ${route.path}`);
};

describe("AI plugins over toFetch", () => {
  // ObservabilityApp registers itself process-wide; later suites in the shard must not trace.
  afterEach(() => {
    resetObservabilityApp();
  });

  it("AiApp serves chat, histories, projects, and the explorer", async () => {
    const table = new AiApp({aiService: {} as never}).fetchRoutes;
    expect(keys(table)).toEqual(
      expect.arrayContaining([
        "POST /gpt/prompt",
        "POST /gpt/remix",
        "GET /gpt/histories",
        "GET /gpt/projects",
        "GET /aiRequestsExplorer",
      ])
    );
    const res = await serve(table)(new Request("http://localhost/gpt/prompt", {method: "POST"}));
    expect(res.status).toBe(401);
  });

  it("AiApp leaves out routes it was not configured for", () => {
    const table = new AiApp({aiService: {} as never, projects: false}).fetchRoutes;
    expect(keys(table).some((key) => key.includes("/gpt/projects"))).toBe(false);
    expect(keys(table).some((key) => key.includes("/files"))).toBe(false);
  });

  it("HarnessApp serves the conversation, task, and approval routes", async () => {
    const table = new HarnessApp({harness: {} as never}).fetchRoutes;
    expect(keys(table)).toEqual(
      expect.arrayContaining([
        "POST /harness/conversations/:id/submit",
        "POST /harness/approvals/:id/approve",
        "GET /harness/tasks/:id/events",
      ])
    );
    const res = await serve(table)(
      new Request("http://localhost/harness/approvals/x/approve", {method: "POST"})
    );
    expect(res.status).toBe(401);
  });

  it("HarnessApp serves the conversation, task, and approval list and read routes", async () => {
    const table = new HarnessApp({harness: {} as never}).fetchRoutes;
    expect(keys(table)).toEqual(
      expect.arrayContaining([
        "GET /harness/conversations",
        "GET /harness/conversations/:id",
        "GET /harness/tasks",
        "GET /harness/tasks/:id",
        "GET /harness/approvals",
        "GET /harness/approvals/:id",
      ])
    );
    const res = await serve(table)(new Request("http://localhost/harness/approvals"));
    expect(res.status).toBe(401);
  });

  it("ObservabilityApp serves the status and prompt routes", async () => {
    const plugin = createLocalObservabilityPlugin();
    const table = new ObservabilityApp({plugins: [plugin as never]}).fetchRoutes;
    expect(keys(table)).toEqual(
      expect.arrayContaining(["GET /ai/observability/status", "GET /ai/observability/prompts"])
    );
    const res = await serve(table)(new Request("http://localhost/ai/observability/status"));
    expect(res.status).toBe(401);
  });

  it("builds the table once", () => {
    const app = new AiApp({aiService: {} as never});
    expect(app.fetchRoutes).toBe(app.fetchRoutes);
  });
});
