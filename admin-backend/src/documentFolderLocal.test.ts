import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {mkdtemp, readdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  LocalDiskStorageAdapter,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";

import {DocumentStorageApp} from "./documentStorageApp";

describe("DELETE /documents/folder on local disk", () => {
  let rootDir: string;
  beforeEach(async () => {
    await setupDb();
    rootDir = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "folder-delete-"));
  });
  afterEach(async () => {
    await rm(rootDir, {force: true, recursive: true});
  });

  it("removes a nested populated folder and its directories, not a sibling", async () => {
    const adapter = new LocalDiskStorageAdapter({
      publicBaseUrl: "https://api.example.test",
      rootDir,
      signingSecret: "s",
    });
    const app = getBaseServer();
    setupAuth(app, UserModel as unknown as UserModelType);
    addAuthRoutes(app, UserModel as unknown as UserModelType);
    new DocumentStorageApp({adapter}).register(app);
    app.use(apiUnauthorizedMiddleware);
    app.use(apiErrorMiddleware);
    const admin = await authAsUser(app, "admin");
    await adapter.put({body: Buffer.from("a"), key: "top/inner/a.txt"});
    await adapter.put({body: Buffer.from("b"), key: "top/b.txt"});
    await adapter.put({body: Buffer.from("c"), key: "topsibling/c.txt"});

    await admin.delete("/documents/folder/top").expect(200);

    const entries = await readdir(rootDir);
    expect(entries).not.toContain("top");
    expect(entries).toContain("topsibling");
    expect((await adapter.get({key: "topsibling/c.txt"})).toString()).toBe("c");
  });
});
