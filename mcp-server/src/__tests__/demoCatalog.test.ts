import {describe, expect, test} from "bun:test";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

import {handleDemoCatalogToolCall} from "../demoCatalog.js";
import {handleToolCall, tools} from "../tools.js";

const PRODUCTION_VERSIONS_URL = "https://terreno-demo.netlify.app/versions.json";

interface ListedComponent {
  categories: string[];
  hidden: boolean;
  name: string;
  route: string;
  storyCount: number;
}

interface ListPayload {
  components: ListedComponent[];
  count: number;
  versionsUrl: string;
}

interface StoryPayload {
  demoUrl: string;
  name: string;
  route: string;
  stories: Array<{id: string; stability: string}>;
  usageExample: string;
  versionsUrl: string;
}

const callJson = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
  const result = await handleToolCall(name, args);
  return JSON.parse(result.content[0]?.text ?? "") as T;
};

const callText = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const result = await handleToolCall(name, args);
  return result.content[0]?.text ?? "";
};

describe("demo catalog tools", () => {
  test("registers both tools with name required on the get tool", () => {
    const list = tools.find((tool) => tool.name === "terreno_list_demo_stories");
    const get = tools.find((tool) => tool.name === "terreno_get_demo_story");
    expect(list).toBeDefined();
    expect(get?.inputSchema.required).toEqual(["name"]);
  });

  describe("terreno_list_demo_stories", () => {
    test("lists visible components with routes and the production versions.json", async () => {
      const payload = await callJson<ListPayload>("terreno_list_demo_stories", {});
      const names = payload.components.map((component) => component.name);
      assert.include(names, "Button");
      assert.notInclude(names, "Native Modules");
      assert.equal(payload.count, payload.components.length);
      assert.equal(payload.versionsUrl, PRODUCTION_VERSIONS_URL);
      const button = payload.components.find((component) => component.name === "Button");
      assert.equal(button?.route, "/demo/Button");
      assert.isAbove(button?.storyCount ?? 0, 0);
    });

    test("filters by category, case-insensitively", async () => {
      const payload = await callJson<ListPayload>("terreno_list_demo_stories", {category: "form"});
      assert.isAbove(payload.count, 0);
      for (const component of payload.components) {
        assert.include(component.categories, "Form");
      }
      assert.notInclude(
        payload.components.map((component) => component.name),
        "Button"
      );
    });

    test("filters by query and can include hidden pages", async () => {
      const byQuery = await callJson<ListPayload>("terreno_list_demo_stories", {query: "email"});
      assert.deepEqual(
        byQuery.components.map((component) => component.name),
        ["Email field"]
      );
      const withHidden = await callJson<ListPayload>("terreno_list_demo_stories", {
        includeHidden: true,
        query: "native modules",
      });
      assert.deepEqual(
        withHidden.components.map((component) => [component.name, component.hidden]),
        [["Native Modules", true]]
      );
    });
  });

  describe("terreno_get_demo_story", () => {
    test("returns Button's usage snippet, route, story ids, and versions.json", async () => {
      const payload = await callJson<StoryPayload>("terreno_get_demo_story", {name: "button"});
      assert.equal(payload.name, "Button");
      assert.include(payload.usageExample, 'import {Button} from "@terreno/ui"');
      assert.equal(payload.route, "/demo/Button");
      assert.equal(payload.demoUrl, "https://terreno-demo.netlify.app/demo/Button");
      assert.include(
        payload.stories.map((story) => story.id),
        "Button / Variants"
      );
      assert.equal(payload.versionsUrl, PRODUCTION_VERSIONS_URL);
    });

    test("answers an unknown name with near matches", async () => {
      const message = await callText("terreno_get_demo_story", {name: "Buton"});
      assert.include(message, 'Unknown demo component "Buton"');
      assert.include(message, "Did you mean: Button");
    });

    test("points at the list tool when nothing is close", async () => {
      const message = await callText("terreno_get_demo_story", {name: "Zzzzzzzzzz"});
      assert.include(message, "terreno_list_demo_stories");
    });

    test("asks for a name when it is missing", async () => {
      const message = await callText("terreno_get_demo_story", {});
      assert.include(message, "Provide a component `name`");
    });
  });

  test("reports a missing catalog instead of throwing", () => {
    const emptyDocs = mkdtempSync(join(tmpdir(), "terreno-mcp-docs-"));
    const previous = process.env.TERRENO_MCP_DOCS_DIR;
    process.env.TERRENO_MCP_DOCS_DIR = emptyDocs;
    try {
      const result = handleDemoCatalogToolCall("terreno_list_demo_stories", {});
      assert.include(result.content[0]?.text, "sync-demo-catalog");
    } finally {
      if (previous === undefined) {
        delete process.env.TERRENO_MCP_DOCS_DIR;
      } else {
        process.env.TERRENO_MCP_DOCS_DIR = previous;
      }
      rmSync(emptyDocs, {force: true, recursive: true});
    }
  });

  test("suggests substring and small-typo matches", async () => {
    assert.include(
      await callText("terreno_get_demo_story", {name: "email"}),
      "Did you mean: Email field"
    );
    assert.include(await callText("terreno_get_demo_story", {name: "Bx"}), "Did you mean: Box");
    assert.include(
      await callText("terreno_get_demo_story", {name: "-"}),
      "terreno_list_demo_stories"
    );
  });

  test("the committed demo/demo-catalog.json indexes Button for the published package", () => {
    const catalogPath = join(import.meta.dir, "..", "..", "..", "demo", "demo-catalog.json");
    const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as Parameters<
      typeof handleDemoCatalogToolCall
    >[2];
    const result = handleDemoCatalogToolCall("terreno_get_demo_story", {name: "Button"}, catalog);
    const payload = JSON.parse(result.content[0]?.text ?? "") as StoryPayload;
    assert.include(payload.usageExample, 'import {Button} from "@terreno/ui"');
    assert.equal(payload.route, "/demo/Button");
    assert.equal(payload.versionsUrl, PRODUCTION_VERSIONS_URL);
  });
});
