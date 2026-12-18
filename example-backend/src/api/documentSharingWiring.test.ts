import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {readFileSync} from "node:fs";
import path from "node:path";
import {logger} from "@terreno/api";
import {getCommsService} from "@terreno/comms";
import {FeatureFlag} from "@terreno/feature-flags";
import type express from "express";
import supertest from "supertest";

import {start} from "../server";
import {signInAs, uploadDocument} from "../tests/documentSharingHarness";

const FLAG_KEY = "document-sharing";
const ENV_KEYS = [
  "DOCUMENT_LINK_SECRET",
  "APP_BASE_URL",
  "DOCUMENT_MAX_FILE_SIZE_MB",
  "DOCUMENT_LINK_MAX_UPLOAD_MB",
] as const;
const savedEnv: Record<string, string | undefined> = {};

const createFlag = async ({enabled}: {enabled: boolean}): Promise<void> => {
  await FeatureFlag.create({
    defaultVariant: enabled ? "on" : "off",
    description: "document sharing",
    enabled,
    key: FLAG_KEY,
    name: "Document sharing",
    rolloutPercentage: 100,
    rules: [],
    type: "boolean",
  });
};

describe("example backend document sharing wiring", () => {
  beforeAll(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  beforeEach(async () => {
    await FeatureFlag.deleteMany({key: FLAG_KEY});
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, "DOCUMENT_LINK_SECRET");
    Reflect.deleteProperty(process.env, "DOCUMENT_MAX_FILE_SIZE_MB");
    Reflect.deleteProperty(process.env, "DOCUMENT_LINK_MAX_UPLOAD_MB");
  });

  describe("upload size limits from the environment", () => {
    it("refuses to start when a limit is not a positive number", async () => {
      process.env.DOCUMENT_LINK_MAX_UPLOAD_MB = "-1";
      await expect(start(true)).rejects.toThrow("DOCUMENT_LINK_MAX_UPLOAD_MB");
    });

    it("applies DOCUMENT_MAX_FILE_SIZE_MB to owner uploads", async () => {
      process.env.DOCUMENT_MAX_FILE_SIZE_MB = "0.001";
      const app: express.Application = await start(true);
      const agent = await signInAs({app, email: "limit@example.com", isAdmin: false});
      const res = await agent.post("/documents/").attach("file", Buffer.alloc(2000, 0x61), {
        contentType: "text/plain",
        filename: "big.txt",
      });
      expect(res.status).toBe(413);
    });
  });

  describe("without DOCUMENT_LINK_SECRET", () => {
    it("boots, warns once naming the variable, and does not mount sharing", async () => {
      Reflect.deleteProperty(process.env, "DOCUMENT_LINK_SECRET");
      const warn = spyOn(logger, "warn");
      const app: express.Application = await start(true);
      const mentions = warn.mock.calls.filter((call) =>
        String(call[0]).includes("DOCUMENT_LINK_SECRET")
      );
      warn.mockRestore();
      expect(mentions).toHaveLength(1);

      const agent = await signInAs({app, email: "nosecret@example.com", isAdmin: false});
      await agent.post("/document-links/share").send({}).expect(404);
      const list = await agent.get("/documents/");
      expect(list.status).toBe(200);
    });
  });

  describe("a fresh setup from .env.example", () => {
    it("carries a development secret that mounts sharing", async () => {
      const template = readFileSync(path.join(import.meta.dir, "../../.env.example"), "utf8");
      const line = template.split("\n").find((entry) => entry.startsWith("DOCUMENT_LINK_SECRET="));
      expect(line).toBeDefined();
      process.env.DOCUMENT_LINK_SECRET = (line ?? "").slice("DOCUMENT_LINK_SECRET=".length);
      expect(process.env.DOCUMENT_LINK_SECRET).not.toBe("");
      const app: express.Application = await start(true);
      const agent = await signInAs({app, email: "fresh@example.com", isAdmin: false});
      await uploadDocument(agent, "fresh.txt");
      const res = await agent
        .post("/document-links/share")
        .send({key: "fresh.txt", recipientEmail: "friend@example.com"});
      expect(res.status).toBeLessThan(300);
    });
  });

  describe("with DOCUMENT_LINK_SECRET", () => {
    let app: express.Application;

    beforeAll(async () => {
      process.env.DOCUMENT_LINK_SECRET = "test-document-link-secret";
      app = await start(true);
    });

    it("shares a document out of the box in development", async () => {
      const agent = await signInAs({app, email: "owner@example.com", isAdmin: false});
      await uploadDocument(agent, "report.txt");
      const res = await agent
        .post("/document-links/share")
        .send({key: "report.txt", recipientEmail: "friend@example.com"});
      expect(res.status).toBeLessThan(300);
      const body = res.body.data ?? res.body;
      expect(body.url).toContain("http://localhost:8082/share/");
    });

    it("rejects an unauthenticated share with 401", async () => {
      await supertest(app)
        .post("/document-links/share")
        .send({key: "report.txt", recipientEmail: "friend@example.com"})
        .expect(401);
    });

    it("answers 403 when the document-sharing flag is off", async () => {
      await createFlag({enabled: false});
      const agent = await signInAs({app, email: "flagoff@example.com", isAdmin: false});
      await uploadDocument(agent, "report.txt");
      await agent
        .post("/document-links/share")
        .send({key: "report.txt", recipientEmail: "friend@example.com"})
        .expect(403);
    });

    it("sends the link mail as sensitive and surfaces a rejected mail as emailError", async () => {
      const sendMail = spyOn(getCommsService(), "sendMail").mockResolvedValue({
        accepted: false,
      } as never);
      const agent = await signInAs({app, email: "mailfail@example.com", isAdmin: false});
      await uploadDocument(agent, "report.txt");
      const res = await agent.post("/document-links/share").send({
        key: "report.txt",
        recipientEmail: "friend@example.com",
        sendEmail: true,
      });
      const options = sendMail.mock.calls.find(
        ([message]) => message.to === "friend@example.com"
      )?.[1];
      sendMail.mockRestore();
      expect(res.status).toBeLessThan(300);
      const body = res.body.data ?? res.body;
      expect(body.link.emailError).toBeTruthy();
      expect(options).toEqual({sensitive: true});
    });

    it("exposes a sent mail to an admin on GET /comms/dev/outbox", async () => {
      const owner = await signInAs({app, email: "outbox-owner@example.com", isAdmin: false});
      await uploadDocument(owner, "report.txt");
      await owner
        .post("/document-links/share")
        .send({key: "report.txt", recipientEmail: "outbox-friend@example.com", sendEmail: true})
        .expect(201);
      const admin = await signInAs({app, email: "outbox-admin@example.com", isAdmin: true});
      const res = await admin
        .get("/comms/dev/outbox")
        .query({to: "outbox-friend@example.com"})
        .expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].to).toBe("outbox-friend@example.com");
      expect(res.body.data[0].text).toContain("/share/");
      expect(Object.keys(res.body.data[0]).sort()).toEqual(["created", "subject", "text", "to"]);
    });

    it("keeps only the newest 50 mails, newest first", async () => {
      const owner = await signInAs({app, email: "ring-owner@example.com", isAdmin: false});
      await uploadDocument(owner, "report.txt");
      for (let index = 0; index < 51; index++) {
        await owner
          .post("/document-links/share")
          .send({key: "report.txt", recipientEmail: `ring${index}@example.com`, sendEmail: true})
          .expect(201);
      }
      const admin = await signInAs({app, email: "ring-admin@example.com", isAdmin: true});
      const res = await admin.get("/comms/dev/outbox").expect(200);
      const recipients = (res.body.data as {to: string}[]).map((mail) => mail.to);
      expect(recipients).toHaveLength(50);
      expect(recipients[0]).toBe("ring50@example.com");
      expect(recipients).not.toContain("ring0@example.com");
    });

    it("answers the outbox 401 unauthenticated and 403 to a non-admin", async () => {
      await supertest(app).get("/comms/dev/outbox").expect(401);
      const user = await signInAs({app, email: "outbox-plain@example.com", isAdmin: false});
      await user.get("/comms/dev/outbox").expect(403);
    });
  });
});
