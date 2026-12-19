import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  logger,
  MemoryStorageAdapter,
  StorageNotFoundError,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import {authAsUser as authWithCredentials} from "@terreno/test";
import type express from "express";
import supertest from "supertest";

import type {DocumentStorageOptions} from "./documentStorageApp";
import {DocumentStorageApp} from "./documentStorageApp";

const buildApp = (options: DocumentStorageOptions): express.Application => {
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);

  new DocumentStorageApp(options).register(app);

  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  return app;
};

const textUpload = (name: string, body: string) => ({
  body: Buffer.from(body),
  options: {contentType: "text/plain", filename: name},
});

// A store whose bucket does not exist yet.
class MissingStoreAdapter extends MemoryStorageAdapter {
  list(): Promise<never> {
    return Promise.reject(new StorageNotFoundError("missing-bucket"));
  }
}

describe("DocumentStorageApp with a storage adapter", () => {
  let adapter: MemoryStorageAdapter;
  let app: express.Application;
  let adminAgent: Awaited<ReturnType<typeof authAsUser>>;

  beforeEach(async () => {
    await setupDb();
    adapter = new MemoryStorageAdapter();
    app = buildApp({adapter});
    adminAgent = await authAsUser(app, "admin");
  });

  afterEach(() => {
    delete process.env.GCS_BUCKET;
  });

  it("uploads a file to the root and lists it", async () => {
    const file = textUpload("a.txt", "hi");
    await adminAgent.post("/documents/").attach("file", file.body, file.options).expect(200);

    const res = await adminAgent.get("/documents/").expect(200);
    expect(res.body.files).toHaveLength(1);
    expect(res.body.files[0].name).toBe("a.txt");
    expect(res.body.files[0].size).toBe(2);
    expect(res.body.files[0].isFolder).toBe(false);
  });

  it("downloads an uploaded file with its content type", async () => {
    const file = textUpload("a.txt", "hi");
    await adminAgent.post("/documents/").attach("file", file.body, file.options).expect(200);

    const res = await adminAgent
      .get("/documents/download/a.txt")
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => cb(null, Buffer.concat(chunks).toString("utf8")));
      })
      .expect(200);
    expect(res.body).toBe("hi");
    expect(res.headers["content-type"]).toContain("text/plain");
  });

  it("answers 404 when downloading a file that is not there", async () => {
    await adminAgent.get("/documents/download/nope.txt").expect(404);
  });

  it("creates a folder and lists it at the root", async () => {
    await adminAgent.post("/documents/folder").send({folderName: "reports"}).expect(200);

    const res = await adminAgent.get("/documents/").expect(200);
    expect(res.body.folders).toContain("reports/");
  });

  it("deletes a file and then lists nothing", async () => {
    const file = textUpload("a.txt", "hi");
    await adminAgent.post("/documents/").attach("file", file.body, file.options).expect(200);

    await adminAgent.delete("/documents/a.txt").expect(200);

    const res = await adminAgent.get("/documents/").expect(200);
    expect(res.body.files).toEqual([]);
  });

  it("deletes a folder with every object inside it", async () => {
    await adminAgent.post("/documents/folder").send({folderName: "reports"}).expect(200);
    const one = textUpload("one.txt", "1");
    const two = textUpload("two.txt", "22");
    await adminAgent
      .post("/documents/")
      .field("prefix", "reports/")
      .attach("file", one.body, one.options)
      .expect(200);
    await adminAgent
      .post("/documents/")
      .field("prefix", "reports/")
      .attach("file", two.body, two.options)
      .expect(200);
    expect((await adapter.list({prefix: "reports/"})).objects.length).toBeGreaterThanOrEqual(2);

    await adminAgent.delete("/documents/folder/reports/").expect(200);

    const remaining = await adapter.list({prefix: "reports/"});
    expect(remaining.objects).toEqual([]);
  });

  it("confines a non-admin to their own users/<id>/ folder", async () => {
    app = buildApp({access: "authenticated", adapter});
    const userA = await authAsUser(app, "notAdmin");
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    const userId = String(user?._id);

    const file = textUpload("a.txt", "hi");
    await userA.post("/documents/").attach("file", file.body, file.options).expect(200);

    const stored = await adapter.list({prefix: ""});
    expect(stored.objects.map((object) => object.key)).toEqual([`users/${userId}/a.txt`]);

    const listed = await userA.get("/documents/").expect(200);
    expect(listed.body.files).toHaveLength(1);
    expect(listed.body.files[0].name).toBe("a.txt");
  });

  it("shows a second non-admin user B none of user A's files", async () => {
    app = buildApp({access: "authenticated", adapter});
    // The seeded "admin+other" user becomes user B, a second non-admin.
    await UserModel.updateOne({email: "admin+other@example.com"}, {$set: {admin: false}});
    const userA = await authAsUser(app, "notAdmin");
    const userB = await authWithCredentials(app, {
      email: "admin+other@example.com",
      password: "otherPassword",
    });

    const file = textUpload("a.txt", "hi");
    await userA.post("/documents/").attach("file", file.body, file.options).expect(200);
    expect((await adapter.list({prefix: ""})).objects).toHaveLength(1);

    const listedByB = await userB.get("/documents/").expect(200);
    expect(listedByB.body.files).toEqual([]);
    expect(listedByB.body.folders).toEqual([]);

    await userB.get("/documents/download/a.txt").expect(404);
  });

  it("answers 401 without a token", async () => {
    await supertest(app).get("/documents/").expect(401);
  });

  it("returns an empty listing when the adapter reports a missing store", async () => {
    app = buildApp({adapter: new MissingStoreAdapter()});
    const agent = await authAsUser(app, "admin");

    const res = await agent.get("/documents/").expect(200);
    expect(res.body).toEqual({files: [], folders: [], prefix: ""});
  });

  it("answers 500 without the document path when the store rejects a write", async () => {
    class FailingPutAdapter extends MemoryStorageAdapter {
      put(): Promise<never> {
        return Promise.reject(new Error("EACCES: /var/docs/secret-diagnosis.txt"));
      }
    }
    app = buildApp({adapter: new FailingPutAdapter()});
    const agent = await authAsUser(app, "admin");
    const errorSpy = spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      const file = textUpload("secret-diagnosis.txt", "hi");
      const res = await agent.post("/documents/").attach("file", file.body, file.options);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("secret-diagnosis");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret-diagnosis");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not answer 503 when an adapter is set and GCS_BUCKET is unset", async () => {
    delete process.env.GCS_BUCKET;
    app = buildApp({adapter, bucketName: ""});
    const agent = await authAsUser(app, "admin");

    await agent.get("/documents/").expect(200);
  });
});

describe("DocumentStorageApp without an adapter or bucket", () => {
  beforeEach(async () => {
    await setupDb();
  });

  it("constructs with no options at all", () => {
    expect(() => new DocumentStorageApp({})).not.toThrow();
  });

  it("answers 503 Storage not configured on list when neither bucketName nor GCS_BUCKET is set", async () => {
    const original = process.env.GCS_BUCKET;
    delete process.env.GCS_BUCKET;
    try {
      const app = buildApp({});
      const agent = await authAsUser(app, "admin");
      const res = await agent.get("/documents/").expect(503);
      expect(res.body.title).toBe("Storage not configured");
    } finally {
      if (original !== undefined) {
        process.env.GCS_BUCKET = original;
      }
    }
  });
});
