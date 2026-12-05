import {afterEach, describe, expect, it} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {isServerUp, startServerIfNeeded, stopServer} from "./demoWebServer.ts";

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => {
  server?.stop(true);
  server = undefined;
});

const serveDev = (status: number): string => {
  server = Bun.serve({
    fetch: () => new Response("demo", {status}),
    port: 0,
  });
  return `http://127.0.0.1:${server.port}`;
};

describe("isServerUp", () => {
  it("is true when /dev answers ok", async () => {
    expect(await isServerUp(serveDev(200))).toBe(true);
  });

  it("is false when /dev errors or nothing listens", async () => {
    expect(await isServerUp(serveDev(500))).toBe(false);
    expect(await isServerUp("http://127.0.0.1:1")).toBe(false);
  });
});

describe("startServerIfNeeded", () => {
  it("reuses a demo already serving and starts nothing", async () => {
    expect(await startServerIfNeeded({baseUrl: serveDev(200)})).toBeUndefined();
  });

  it("asks for an export when nothing serves and demo/dist is missing", async () => {
    const emptyDist = mkdtempSync(join(tmpdir(), "demo-dist-"));
    try {
      await expect(
        startServerIfNeeded({baseUrl: "http://127.0.0.1:1", distDir: emptyDist})
      ).rejects.toThrow("Run `bun run --cwd demo export` first.");
    } finally {
      rmSync(emptyDist, {force: true, recursive: true});
    }
  });
});

describe("stopServer", () => {
  it("ignores a process group that already exited", () => {
    expect(() => stopServer({pid: 2_147_483_000})).not.toThrow();
  });
});
