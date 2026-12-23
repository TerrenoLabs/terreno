import {expect, test} from "bun:test";
import {handlePromptRequest} from "../prompts.js";

test("the bootstrap prompt tells agents to run bun run dev, not the old manual sequence", () => {
  const text = handlePromptRequest("terreno_bootstrap", {
    appDisplayName: "My App",
    appName: "my-app",
  }).messages[0].content.text;
  expect(text).toContain("bun run dev");
  expect(text).not.toContain("start MongoDB as a replica set");
  expect(text).not.toContain("in another terminal");
});
