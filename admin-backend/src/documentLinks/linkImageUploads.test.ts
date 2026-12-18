import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import {expectAPIError} from "@terreno/test";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {DocumentStorageApp, type DocumentStorageOptions} from "../documentStorageApp";
import {
  exifSegment,
  FAKE_GPS_TEXT,
  heif,
  jfifSegment,
  jpeg,
  png,
  pngChunk,
  webpWithMetadata,
} from "../tests/imageFixtures";

type Mail = {to: string; subject: string; text: string};

const APP_BASE_URL = "https://app.example.test";
const RECIPIENT = "family@example.com";

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
}

const buildApp = (extra: Partial<DocumentStorageOptions> = {}): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  new AuditApp().register(app);
  new DocumentStorageApp({
    access: "authenticated",
    adapter,
    ...extra,
    sharing: {
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail: async (mail: Mail): Promise<void> => {
        mails.push(mail);
      },
      ...extra.sharing,
    },
  }).register(app);
  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  return {adapter, app, mails};
};

const HEIF_TITLE = "HEIC photos are not supported. Upload a JPEG or PNG.";
const UNREADABLE_IMAGE_TITLE = "Image could not be read";

const has = (bytes: Buffer, text: string): boolean => bytes.includes(Buffer.from(text, "latin1"));

const gpsPhoto = (): Buffer => jpeg([jfifSegment(), exifSegment({orientation: 6})]);

describe("image uploads", () => {
  let h: Harness;
  let owner: Awaited<ReturnType<typeof authAsUser>>;
  let ownerId: string;

  const setup = async (extra: Partial<DocumentStorageOptions> = {}): Promise<void> => {
    h = buildApp(extra);
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    ownerId = String(user?._id);
    owner = await authAsUser(h.app, "notAdmin");
  };

  const ownerUpload = (name: string, body: Buffer, contentType: string): supertest.Test =>
    owner.post("/documents/").attach("file", body, {contentType, filename: name});

  const storedUnder = async (prefix: string): Promise<Buffer[]> => {
    const {objects} = await h.adapter.list({prefix});
    return Promise.all(objects.map((object) => h.adapter.get({key: object.key})));
  };

  // Creates a request link and verifies the recipient; answers the session and verify reply.
  const requestSession = async (): Promise<{
    id: string;
    link: Record<string, unknown>;
    session: string;
  }> => {
    const res = await owner.post("/document-links/request").send({recipientEmail: RECIPIENT});
    expect(res.status).toBe(201);
    const token = String(res.body.data.url).slice(`${APP_BASE_URL}/upload/`.length);
    await supertest(h.app)
      .post("/document-links/access/start")
      .send({email: RECIPIENT, token})
      .expect(202);
    const code = h.mails[h.mails.length - 1]?.text.match(/\b(\d{6})\b/)?.[1] ?? "";
    const verified = await supertest(h.app)
      .post("/document-links/access/verify")
      .send({code, email: RECIPIENT, token})
      .expect(200);
    return {
      id: res.body.data.link._id,
      link: verified.body.data.link,
      session: verified.body.data.session,
    };
  };

  const linkUpload = (
    session: string,
    name: string,
    body: Buffer,
    contentType: string
  ): supertest.Test =>
    supertest(h.app)
      .post("/documents/links/upload")
      .set("Authorization", `DocumentLink ${session}`)
      .attach("file", body, {contentType, filename: name});

  beforeEach(async () => {
    await setupDb();
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
    await setup();
  });

  afterEach(() => {
    resetAuditRecorderForTests();
  });

  describe("owner upload", () => {
    it("stores a JPEG without its GPS EXIF and reports the stored size", async () => {
      const res = await ownerUpload("photo.jpg", gpsPhoto(), "image/jpeg");
      expect(res.status).toBe(200);
      const [stored] = await storedUnder(`users/${ownerId}/`);
      expect(has(stored, FAKE_GPS_TEXT)).toBe(false);
      // Orientation 6 is written back in a minimal EXIF so the photo stays upright.
      expect(has(stored, "Exif")).toBe(true);
      expect(res.body.size).toBe(stored.length);
    });

    it("stores PNG and WebP without their text and EXIF metadata", async () => {
      const textPng = png([pngChunk("tEXt", Buffer.from(`Location\0${FAKE_GPS_TEXT}`))]);
      await ownerUpload("a.png", textPng, "image/png").expect(200);
      await ownerUpload("b.webp", webpWithMetadata(), "image/webp").expect(200);
      const stored = await storedUnder(`users/${ownerId}/`);
      expect(stored).toHaveLength(2);
      for (const bytes of stored) {
        expect(has(bytes, FAKE_GPS_TEXT)).toBe(false);
      }
    });

    it("cleans a JPEG the owner allowed under a looser type", async () => {
      await setup({allowedMimeTypes: ["application/octet-stream"]});
      await ownerUpload("photo.bin", gpsPhoto(), "application/octet-stream").expect(200);
      const [stored] = await storedUnder(`users/${ownerId}/`);
      expect(has(stored, FAKE_GPS_TEXT)).toBe(false);
    });

    it("answers 400 for a JPEG it cannot read and stores nothing", async () => {
      const res = await ownerUpload("bad.jpg", gpsPhoto().subarray(0, 40), "image/jpeg");
      expectAPIError(res, {status: 400, title: UNREADABLE_IMAGE_TITLE});
      expect(await storedUnder("")).toHaveLength(0);
    });

    it("refuses HEIC, declared or sniffed, even when the owner allows it", async () => {
      await setup({allowedMimeTypes: ["image/heic", "image/jpeg"]});
      const declared = await ownerUpload("photo.heic", heif(), "image/heic");
      expectAPIError(declared, {status: 400, title: HEIF_TITLE});
      const sniffed = await ownerUpload("photo.jpg", heif(), "image/jpeg");
      expectAPIError(sniffed, {status: 400, title: HEIF_TITLE});
      expect(await storedUnder("")).toHaveLength(0);
    });

    it("answers 413 for a file over maxFileSize", async () => {
      await setup({maxFileSize: 100});
      const res = await ownerUpload("big.txt", Buffer.alloc(101, 0x61), "text/plain");
      expectAPIError(res, {status: 413, title: "File too large"});
    });

    it("accepts files over the old 10 MB default", async () => {
      const big = Buffer.alloc(11 * 1024 * 1024, 0x61);
      await ownerUpload("big.txt", big, "text/plain").expect(200);
    });
  });

  describe("request-link upload", () => {
    it("stores a JPEG without GPS EXIF or appended secondary images", async () => {
      const {session} = await requestSession();
      const withTrailer = Buffer.concat([gpsPhoto(), jpeg([exifSegment({orientation: 1})])]);
      const res = await linkUpload(session, "photo.jpg", withTrailer, "image/jpeg");
      expect(res.status).toBe(201);
      const [stored] = await storedUnder(`users/${ownerId}/requests/`);
      expect(has(stored, FAKE_GPS_TEXT)).toBe(false);
      expect(res.body.data.size).toBe(stored.length);
    });

    it("answers 400 for an unreadable image without using a file slot", async () => {
      const {id, session} = await requestSession();
      const res = await linkUpload(session, "bad.png", png().subarray(0, 30), "image/png");
      expectAPIError(res, {status: 400, title: UNREADABLE_IMAGE_TITLE});
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.filesReceived).toBe(0);
      expect(await storedUnder("")).toHaveLength(0);
    });

    it("refuses HEIC declared or sniffed with 400", async () => {
      const {session} = await requestSession();
      expectAPIError(await linkUpload(session, "a.heic", heif(), "image/heic"), {
        status: 400,
        title: HEIF_TITLE,
      });
      expectAPIError(await linkUpload(session, "a.jpg", heif(), "image/jpeg"), {
        status: 400,
        title: HEIF_TITLE,
      });
    });

    it("reports maxFileSize in the verify reply, defaulting to the owner limit", async () => {
      await setup({maxFileSize: 5000});
      const {link} = await requestSession();
      expect(link.maxFileSize).toBe(5000);
    });

    it("defaults the reported limit to 25 MB", async () => {
      const {link} = await requestSession();
      expect(link.maxFileSize).toBe(25 * 1024 * 1024);
    });

    it("enforces maxUploadFileSize apart from the owner limit", async () => {
      await setup({
        maxFileSize: 1000,
        sharing: {appBaseUrl: APP_BASE_URL, codeSecret: "x", maxUploadFileSize: 200, sendMail},
      });
      const {link, session} = await requestSession();
      expect(link.maxFileSize).toBe(200);
      const body = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(300, 0x61)]);
      const refused = await linkUpload(session, "a.pdf", body, "application/pdf");
      expectAPIError(refused, {status: 413, title: "File too large"});
      await ownerUpload("a.pdf", body, "application/pdf").expect(200);
    });

    it("lets a request link accept more than the owner limit", async () => {
      await setup({
        maxFileSize: 100,
        sharing: {appBaseUrl: APP_BASE_URL, codeSecret: "x", maxUploadFileSize: 1000, sendMail},
      });
      const {session} = await requestSession();
      const body = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(300, 0x61)]);
      await linkUpload(session, "a.pdf", body, "application/pdf").expect(201);
      const owned = await ownerUpload("b.pdf", body, "application/pdf");
      expectAPIError(owned, {status: 413});
    });
  });

  // Replaced per test by `buildApp`; this records into the harness that is current.
  const sendMail = async (mail: Mail): Promise<void> => {
    h.mails.push(mail);
  };
});
