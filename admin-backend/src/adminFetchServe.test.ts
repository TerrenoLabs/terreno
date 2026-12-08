import {describe, expect, it} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {PassThrough} from "node:stream";
import {generateTokens, TerrenoApp, toFetch, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import request from "supertest";
import {DocumentStorageApp} from "./documentStorageApp";

// T12: the admin routes are fetch-core routes, served by `toFetch` as well as Express.

const ORIGIN = "http://localhost";
const CONTENT = "%PDF-1.4 download bytes";

const fakeBucket = (saved: Array<{path: string; data: Buffer; contentType?: string}>) => ({
  file: (filePath: string) => ({
    createReadStream: () => {
      const stream = new PassThrough();
      setImmediate(() => stream.end(CONTENT));
      return stream;
    },
    delete: async () => [{}],
    getMetadata: async () => [
      {contentType: "application/pdf", size: String(Buffer.byteLength(CONTENT))},
    ],
    name: filePath,
    save: async (data: Buffer, opts?: {contentType?: string}) => {
      saved.push({contentType: opts?.contentType, data, path: filePath});
    },
  }),
  getFiles: async () => [[], null, {prefixes: []}],
});

const makeApp = (saved: Array<{path: string; data: Buffer; contentType?: string}>): TerrenoApp => {
  const plugin = new DocumentStorageApp({bucketName: "test-bucket", folderPrefix: "tenant/"});
  // Swap the GCS client for an in-memory one without mocking the module.
  (plugin as unknown as {storage: unknown}).storage = {bucket: () => fakeBucket(saved)};
  return new TerrenoApp({
    legacyAuth: true,
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as unknown as UserModelType,
  } as never).register(plugin);
};

const build = async (
  saved: Array<{path: string; data: Buffer; contentType?: string}> = []
): Promise<{
  fetch: (req: Request) => Promise<Response>;
  express: () => ReturnType<TerrenoApp["build"]>;
  admin: string;
  notAdmin: string;
}> => {
  const users = await setupDb();
  const app = makeApp(saved);
  const tokenFor = async (email: string): Promise<string> => {
    const user = users.find((entry) => (entry as unknown as {email: string}).email === email);
    return (await generateTokens(user as never)).token as string;
  };
  return {
    admin: await tokenFor("admin@example.com"),
    // A second app instance, so the Express adapter is built independently of `toFetch`.
    express: () => makeApp(saved).build(),
    fetch: toFetch(app as never),
    notAdmin: await tokenFor("notAdmin@example.com"),
  };
};

describe("DocumentStorageApp over toFetch", () => {
  it("downloads a file with the same bytes and headers", async () => {
    const {fetch, admin} = await build();
    const res = await fetch(
      new Request(`${ORIGIN}/documents/download/report.pdf`, {
        headers: {authorization: `Bearer ${admin}`},
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="report.pdf"');
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(CONTENT)));
    expect(await res.text()).toBe(CONTENT);
  });

  it("downloads the same bytes and headers over toFetch as over Express", async () => {
    const {fetch, express, admin} = await build();
    const viaFetch = await fetch(
      new Request(`${ORIGIN}/documents/download/report.pdf`, {
        headers: {authorization: `Bearer ${admin}`},
      })
    );
    const viaExpress = await request(express())
      .get("/documents/download/report.pdf")
      .set("authorization", `Bearer ${admin}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(viaExpress.status).toBe(200);
    expect(viaFetch.status).toBe(viaExpress.status);
    for (const header of ["content-type", "content-disposition", "content-length"]) {
      expect(`${header}: ${viaFetch.headers.get(header)}`).toBe(
        `${header}: ${viaExpress.headers[header]}`
      );
    }
    const fetchBytes = Buffer.from(await viaFetch.arrayBuffer());
    expect(fetchBytes.equals(viaExpress.body as Buffer)).toBe(true);
    expect(fetchBytes.toString()).toBe(CONTENT);
  });

  it("rejects a download with no token (401) and a non-admin (403)", async () => {
    const {fetch, notAdmin} = await build();
    const anon = await fetch(new Request(`${ORIGIN}/documents/download/report.pdf`));
    expect(anon.status).toBe(401);
    const denied = await fetch(
      new Request(`${ORIGIN}/documents/download/report.pdf`, {
        headers: {authorization: `Bearer ${notAdmin}`},
      })
    );
    expect(denied.status).toBe(403);
  });

  it("uploads a multipart file and sanitizes its name", async () => {
    const saved: Array<{path: string; data: Buffer; contentType?: string}> = [];
    const {fetch, admin} = await build(saved);
    const form = new FormData();
    form.set("file", new File(["hello upload"], "my report.txt", {type: "text/plain"}));
    form.set("prefix", "inbox/");
    const res = await fetch(
      new Request(`${ORIGIN}/documents/`, {
        body: form,
        headers: {authorization: `Bearer ${admin}`},
        method: "POST",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {fullPath: string; name: string; size: number};
    expect(body.name).toBe("my_report.txt");
    expect(body.fullPath).toBe("inbox/my_report.txt");
    expect(body.size).toBe(12);
    expect(saved).toHaveLength(1);
    expect(saved[0].path).toBe("tenant/inbox/my_report.txt");
    expect(saved[0].contentType).toBe("text/plain");
    expect(saved[0].data.toString()).toBe("hello upload");
  });

  it("answers 400 when the upload has no file", async () => {
    const {fetch, admin} = await build();
    const form = new FormData();
    form.set("prefix", "inbox/");
    const res = await fetch(
      new Request(`${ORIGIN}/documents/`, {
        body: form,
        headers: {authorization: `Bearer ${admin}`},
        method: "POST",
      })
    );
    expect(res.status).toBe(400);
  });
});

// Raw Express routing: an Express router (under any name), `express.static`, or a route or
// middleware registered straight on an app or router object. The fetch core mounts every
// route on both adapters, so none of these may remain in the T12 files. The one allowed
// `use(...)` mounts fetch-core routes: its handler argument is `toExpress(...)` or a
// `modelRouter(...)` (compiled onto the fetch core), optionally after a mount path.
const RAW_EXPRESS_PATTERNS: Array<{name: string; pattern: RegExp}> = [
  {name: "asyncHandler", pattern: /\basyncHandler\b/g},
  {name: "express.Router()", pattern: /\bexpress\.Router\s*\(/g},
  {name: "Router()", pattern: /(?<![.\w])Router\s*\(\s*\)/g},
  {name: "express.static()", pattern: /\bexpress\.static\s*\(/g},
  {
    name: "app/router route or middleware",
    pattern:
      /\b(app|router|\w+Router|modelBase|target|base)\.(get|post|put|patch|delete|all|use|route)\s*\(/g,
  },
];

const MOUNTS_FETCH_ROUTES =
  /^\s*(?:(?:`[^`]*`|"[^"]*"|'[^']*'|[\w.]+)\s*,\s*)?(?:toExpress|modelRouter)\s*\(/;

const rawExpressHits = (file: string, source: string): string[] => {
  const hits: string[] = [];
  for (const {name, pattern} of RAW_EXPRESS_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const index = match.index ?? 0;
      const rest = source.slice(index + match[0].length);
      if (match[2] === "use" && MOUNTS_FETCH_ROUTES.test(rest)) {
        continue;
      }
      const line = source.slice(0, index).split("\n").length;
      const text = source.split("\n")[line - 1].trim();
      hits.push(`${file}:${line} ${name}: ${text}`);
    }
  }
  return hits;
};

describe("admin serve routes are fetch-core routes", () => {
  const read = (file: string): string => fs.readFileSync(path.resolve(__dirname, file), "utf8");

  it("leaves no raw Express routing in the admin-backend route files", () => {
    const hits = ["adminApp.ts", "adminMigrations.ts", "documentStorageApp.ts"].flatMap((file) =>
      rawExpressHits(file, read(file))
    );
    expect(hits).toEqual([]);
  });

  it("leaves no raw Express routing in admin-spa serve.ts", () => {
    expect(rawExpressHits("serve.ts", read("../../admin-spa/src/serve.ts"))).toEqual([]);
  });

  it("serves document upload with `multipart` and download with `file`", () => {
    const source = read("documentStorageApp.ts");
    expect(/\bmultipart\s*\(\s*\{/.test(source)).toBe(true);
    expect(/\bfile\s*\(\s*\{/.test(source)).toBe(true);
  });

  it("serves the admin SPA's static files and page fallback with `file`", () => {
    const source = read("../../admin-spa/src/serve.ts");
    expect(/import\s*\{[^}]*\bfile\b[^}]*\}\s*from\s*"@terreno\/api"/.test(source)).toBe(true);
    expect(/\bfile\s*\(\s*\{/.test(source)).toBe(true);
  });
});
