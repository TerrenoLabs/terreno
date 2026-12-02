import {describe, expect, it} from "bun:test";
import {join} from "node:path";

import * as subpath from "./sentry";

const loadedFrameworkFiles = async (entry: string): Promise<number> => {
  const script = `await import(${JSON.stringify(entry)});
const loaded = Object.keys(require.cache).filter((path) => /node_modules\\/(express|mongoose)\\//.test(path));
process.stdout.write(String(loaded.length));`;
  const proc = Bun.spawn([process.execPath, "-e", script], {stdout: "pipe"});
  const output = await new Response(proc.stdout).text();
  await proc.exited;
  return Number(output.trim());
};

describe("@terreno/api/sentry subpath", () => {
  it("exports the data collection baseline and the error tracking helper", () => {
    expect(subpath.SENTRY_V10_DATA_COLLECTION.userInfo).toBe(false);
    expect(typeof subpath.initErrorTracking).toBe("function");
    expect(typeof subpath.redactSensitiveEvent).toBe("function");
  });

  it("loads neither express nor mongoose, so Sentry can patch them afterwards", async () => {
    expect(await loadedFrameworkFiles(join(__dirname, "sentry.ts"))).toBe(0);
  });

  it("detects the framework when the root barrel is loaded (the check can fail)", async () => {
    expect(await loadedFrameworkFiles(join(__dirname, "index.ts"))).toBeGreaterThan(0);
  });
});
