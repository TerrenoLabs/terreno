import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import {FeatureFlag} from "@terreno/feature-flags";
import type express from "express";
import supertest from "supertest";

import {signInAs} from "../tests/documentSharingHarness";

// NODE_ENV is read when server modules load, so it is set before the dynamic import.
describe("example backend document sharing in production", () => {
  const saved = {
    GCS_BUCKET: process.env.GCS_BUCKET,
    NODE_ENV: process.env.NODE_ENV,
  };
  let app: express.Application;

  beforeAll(async () => {
    process.env.NODE_ENV = "production";
    process.env.BETTER_AUTH_SECRET = "terreno-example-test-better-auth-secret-32";
    process.env.DOCUMENT_LINK_SECRET = "test-document-link-secret";
    Reflect.deleteProperty(process.env, "GCS_BUCKET");
    const {start} = await import("../server");
    app = await start(true);
  });

  afterAll(() => {
    process.env.NODE_ENV = saved.NODE_ENV;
    Reflect.deleteProperty(process.env, "DOCUMENT_LINK_SECRET");
    if (saved.GCS_BUCKET !== undefined) {
      process.env.GCS_BUCKET = saved.GCS_BUCKET;
    }
  });

  it("does not mount the dev outbox", async () => {
    const admin = await signInAs({app, email: "prod-admin@example.com", isAdmin: true});
    await admin.get("/comms/dev/outbox").expect(404);
  });

  it("serves no local-disk storage URLs", async () => {
    const res = await supertest(app).get(
      `/storage/local/users/u1/a.txt?action=read&expires=9999999999&sig=${"0".repeat(64)}`
    );
    expect(res.status).toBe(404);
    expect(res.body.title).not.toBe("Invalid storage URL");
  });

  it("keeps Documents at 503 with no bucket and no local fallback", async () => {
    const agent = await signInAs({app, email: "prod-user@example.com", isAdmin: false});
    await agent.get("/documents/").expect(503);
  });

  it("answers share 403 when the document-sharing flag does not exist", async () => {
    await FeatureFlag.deleteMany({key: "document-sharing"});
    const agent = await signInAs({app, email: "prod-share@example.com", isAdmin: false});
    await agent
      .post("/document-links/share")
      .send({key: "report.txt", recipientEmail: "friend@example.com"})
      .expect(403);
  });
});
