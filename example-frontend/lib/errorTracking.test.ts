import {describe, expect, it} from "bun:test";

describe("example-frontend error tracking bootstrap", () => {
  it("loads without a DSN and leaves error tracking off", async () => {
    await expect(import("./errorTracking")).resolves.toBeDefined();
    const {initErrorTracking} = await import("@terreno/syncdb/errorTracking");
    expect(initErrorTracking()).toBe(false);
  });
});
