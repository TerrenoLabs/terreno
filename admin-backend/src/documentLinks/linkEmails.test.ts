import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  createAuditEventModel,
  flushAuditRecorderForTests,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {DocumentStorageApp} from "../documentStorageApp";

type Mail = {to: string; subject: string; text: string; html?: string};
type TemplateData = {
  appName: string;
  code?: string;
  expiresAt: unknown;
  senderName: string;
  url?: string;
};
type Template = (data: TemplateData) => {subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";
const SENDER_NAME = "Pat Sender";
const FILE_NAME = "secret-diagnosis-report.txt";
const NOTE = "confidential-note-text-xyz";

interface Harness {
  app: express.Application;
  mails: Mail[];
}

const buildApp = (
  options: {
    appName?: string;
    sendMail?: (mail: Mail) => Promise<void>;
    templates?: {shareLink?: Template; requestLink?: Template; code?: Template};
  } = {}
): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  new AuditApp().register(app);
  new DocumentStorageApp({
    access: "authenticated",
    adapter,
    sharing: {
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail:
        options.sendMail ??
        (async (mail: Mail): Promise<void> => {
          mails.push(mail);
        }),
      ...(options.appName ? {appName: options.appName} : {}),
      ...(options.templates ? {templates: options.templates} : {}),
    } as never,
  }).register(app);
  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  (app as unknown as {adapter: MemoryStorageAdapter}).adapter = adapter;
  return {app, mails};
};

describe("document links: email the link", () => {
  let ownerId: string;

  const seedFile = async (h: Harness): Promise<void> => {
    const adapter = (h.app as unknown as {adapter: MemoryStorageAdapter}).adapter;
    await adapter.put({
      body: Buffer.from("hello"),
      contentType: "text/plain",
      key: `users/${ownerId}/${FILE_NAME}`,
    });
  };

  const emailedRows = async (linkId: string): Promise<Array<{after?: Record<string, unknown>}>> => {
    await flushAuditRecorderForTests();
    const AuditEvent = createAuditEventModel(mongoose.connection);
    const rows = await AuditEvent.find({modelName: "DocumentLink", recordId: linkId});
    return rows.filter((row) => row.after?.shareAction === "emailed");
  };

  beforeEach(async () => {
    await setupDb();
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
    await mongoose.connection.collection("auditevents").deleteMany({});
    await UserModel.updateOne({email: "notAdmin@example.com"}, {name: SENDER_NAME});
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    ownerId = String(user?._id);
  });

  afterEach(() => {
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  const shareBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    key: FILE_NAME,
    note: NOTE,
    recipientEmail: "r@example.com",
    ...extra,
  });

  it("sendEmail: true sends one mail with the url and sender name, never the file name or note", async () => {
    const h = buildApp();
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody({sendEmail: true}));
    expect(res.status).toBe(201);
    expect(h.mails).toHaveLength(1);
    const mail = h.mails[0];
    expect(mail.to).toBe("r@example.com");
    expect(mail.text).toContain(res.body.data.url);
    expect(mail.text).toContain(SENDER_NAME);
    for (const part of [mail.subject, mail.text, mail.html ?? ""]) {
      expect(part).not.toContain(FILE_NAME);
      expect(part).not.toContain(NOTE);
    }
    const rows = await emailedRows(res.body.data.link._id);
    expect(rows).toHaveLength(1);
    expect(rows[0].after?.failed).toBeUndefined();
  });

  it("sendEmail omitted sends no mail and still returns the url", async () => {
    const h = buildApp();
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody());
    expect(res.status).toBe(201);
    expect(res.body.data.url).toStartWith(`${APP_BASE_URL}/share/`);
    expect(h.mails).toHaveLength(0);
    expect(await emailedRows(res.body.data.link._id)).toHaveLength(0);
  });

  it("sendEmail: false sends no mail", async () => {
    const h = buildApp();
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody({sendEmail: false}));
    expect(res.status).toBe(201);
    expect(h.mails).toHaveLength(0);
  });

  it("when sendMail rejects, still 201 with url, emailError, and a failed emailed row", async () => {
    const h = buildApp({
      sendMail: async (): Promise<void> => {
        throw new Error("smtp down");
      },
    });
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody({sendEmail: true}));
    expect(res.status).toBe(201);
    expect(res.body.data.url).toStartWith(`${APP_BASE_URL}/share/`);
    expect(res.body.data.link.emailError).toBe("Email could not be sent");
    expect(JSON.stringify(res.body)).not.toContain("smtp down");
    const rows = await emailedRows(res.body.data.link._id);
    expect(rows).toHaveLength(1);
    expect(rows[0].after?.failed).toBe(true);
  });

  it("a custom templates.code subject is used for the code mail", async () => {
    const h = buildApp({
      templates: {
        code: ({code}) => ({subject: "Custom code subject", text: `Code: ${code}`}),
      },
    });
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody());
    const token = String(res.body.data.url).slice(`${APP_BASE_URL}/share/`.length);
    await supertest(h.app)
      .post("/document-links/access/start")
      .send({email: "r@example.com", token})
      .expect(202);
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toBe("Custom code subject");
    expect(h.mails[0].text).toMatch(/Code: \d{6}/);
  });

  it("a custom templates.shareLink is used, receives appName, url and sender name", async () => {
    const seen: TemplateData[] = [];
    const h = buildApp({
      appName: "Flourish",
      templates: {
        shareLink: (data) => {
          seen.push(data);
          return {subject: "Custom share subject", text: `Open ${data.url}`};
        },
      },
    });
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    const res = await owner.post("/document-links/share").send(shareBody({sendEmail: true}));
    expect(res.status).toBe(201);
    expect(h.mails[0].subject).toBe("Custom share subject");
    expect(h.mails[0].text).toBe(`Open ${res.body.data.url}`);
    expect(seen).toHaveLength(1);
    expect(seen[0].appName).toBe("Flourish");
    expect(seen[0].senderName).toBe(SENDER_NAME);
    expect(seen[0].url).toBe(res.body.data.url);
    expect(seen[0].expiresAt).toBeDefined();
  });

  it("the default share mail names the app as Terreno when appName is unset", async () => {
    const h = buildApp();
    await seedFile(h);
    const owner = await authAsUser(h.app, "notAdmin");
    await owner
      .post("/document-links/share")
      .send(shareBody({sendEmail: true}))
      .expect(201);
    expect(`${h.mails[0].subject} ${h.mails[0].text}`).toContain("Terreno");
  });
});
