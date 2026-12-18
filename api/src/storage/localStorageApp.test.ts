import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {createHmac} from "node:crypto";
import {mkdtemp, readdir, rm, symlink, writeFile} from "node:fs/promises";
import http from "node:http";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import path from "node:path";
import {Readable, Writable} from "node:stream";
import {freezeTime} from "@terreno/test";
import type express from "express";
import supertest from "supertest";
import winston from "winston";

import type {UserModel as UserModelType} from "../auth";
import {winstonLogger} from "../logger";
import {TerrenoApp} from "../terrenoApp";
import {UserModel} from "../tests";
import {LocalDiskStorageAdapter} from "./localDiskAdapter";
import {LocalStorageApp} from "./localStorageApp";
import {StorageNotFoundError} from "./types";

const BASE_URL = "https://api.example.com";
const NOW = "2030-01-01T00:00:00Z";

describe("LocalStorageApp", () => {
  let rootDir: string;
  let adapter: LocalDiskStorageAdapter;

  const buildApp = (maxFileSize?: number, theAdapter = adapter): express.Application =>
    new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as UserModelType,
    })
      .addMiddleware(new LocalStorageApp({adapter: theAdapter, maxFileSize}).mount)
      .build();

  // Signed URLs are absolute; supertest wants the path and query.
  const toPath = (url: string): string => url.slice(BASE_URL.length);

  const signed = async (
    action: "read" | "write",
    key: string,
    contentType?: string,
    adapterToUse: LocalDiskStorageAdapter = adapter
  ): Promise<string> =>
    toPath(await adapterToUse.getSignedUrl({action, contentType, expiresInSeconds: 60, key}));

  beforeEach(async () => {
    freezeTime(NOW);
    rootDir = await mkdtemp(path.join(tmpdir(), "terreno-local-app-"));
    adapter = new LocalDiskStorageAdapter({
      publicBaseUrl: BASE_URL,
      rootDir,
      signingSecret: "test-signing-secret",
    });
  });

  afterEach(async () => {
    await rm(rootDir, {force: true, recursive: true});
  });

  it("PUT to a write url then GET on a read url round-trips the body and content type", async () => {
    const app = buildApp();
    await supertest(app)
      .put(await signed("write", "a/b.txt", "text/plain"))
      .set("Content-Type", "text/plain")
      .send(Buffer.from("hello"))
      .expect(200);

    const res = await supertest(app)
      .get(await signed("read", "a/b.txt"))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((res.body as Buffer).toString()).toBe("hello");
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  describe("refusals", () => {
    it("GET with a write url is 403 Invalid storage URL", async () => {
      const app = buildApp();
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const res = await supertest(app)
        .get(await signed("write", "k.txt"))
        .expect(403);
      expect(res.body.title).toBe("Invalid storage URL");
    });

    it("PUT with a read url is 403 Invalid storage URL", async () => {
      const res = await supertest(buildApp())
        .put(await signed("read", "k.txt"))
        .send(Buffer.from("x"))
        .expect(403);
      expect(res.body.title).toBe("Invalid storage URL");
      expect(await adapter.head({key: "k.txt"})).toBeNull();
    });

    it("a sig changed by one character is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = await signed("read", "k.txt");
      const last = url.slice(-1);
      const tampered = url.slice(0, -1) + (last === "0" ? "1" : "0");
      await supertest(buildApp()).get(tampered).expect(403);
    });

    it("a changed key is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "other.txt"});
      const url = (await signed("read", "k.txt")).replace("/k.txt", "/other.txt");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("an altered expires is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = (await signed("read", "k.txt")).replace(/expires=\d+/, "expires=9999999999");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("an expired url is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = await signed("read", "k.txt");
      freezeTime("2030-01-01T00:01:01Z");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("is valid through its expires second and 403 one second later", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = await signed("read", "k.txt");
      freezeTime("2030-01-01T00:01:00Z");
      await supertest(buildApp()).get(url).expect(200);
      freezeTime("2030-01-01T00:01:01Z");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("a url missing its expires is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = (await signed("read", "k.txt")).replace(/expires=\d+&?/, "");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("a url missing its action is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = (await signed("read", "k.txt")).replace(/action=read&?/, "");
      await supertest(buildApp()).get(url).expect(403);
    });

    it("a url with a repeated sig parameter is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = await signed("read", "k.txt");
      const sig = new URL(url, BASE_URL).searchParams.get("sig");
      await supertest(buildApp()).get(`${url}&sig=${sig}`).expect(403);
    });

    it("an uppercase copy of a valid sig is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      const url = await signed("read", "k.txt");
      const sig = new URL(url, BASE_URL).searchParams.get("sig") as string;
      await supertest(buildApp()).get(url.replace(sig, sig.toUpperCase())).expect(403);
    });

    for (const expiresInSeconds of [Number.POSITIVE_INFINITY, Number.NaN]) {
      it(`a url signed with expiresInSeconds ${expiresInSeconds} is 403`, async () => {
        await adapter.put({body: Buffer.from("x"), key: "k.txt"});
        const url = toPath(
          await adapter.getSignedUrl({action: "read", expiresInSeconds, key: "k.txt"})
        );
        await supertest(buildApp()).get(url).expect(403);
      });
    }

    it("a write url signed for one key cannot upload to another", async () => {
      const url = (await signed("write", "a.txt", "text/plain")).replace("/a.txt", "/b.txt");
      await supertest(buildApp())
        .put(url)
        .set("Content-Type", "text/plain")
        .send(Buffer.from("x"))
        .expect(403);
      expect(await adapter.head({key: "b.txt"})).toBeNull();
    });

    it("a url missing its sig is 403", async () => {
      await adapter.put({body: Buffer.from("x"), key: "k.txt"});
      await supertest(buildApp()).get("/storage/local/k.txt").expect(403);
    });

    it("PUT with a different Content-Type than signed is 403 and stores nothing", async () => {
      await supertest(buildApp())
        .put(await signed("write", "k.txt", "text/plain"))
        .set("Content-Type", "text/html")
        .send(Buffer.from("x"))
        .expect(403);
      expect(await adapter.head({key: "k.txt"})).toBeNull();
    });

    it("a traversal key is refused and nothing outside rootDir is read", async () => {
      await Bun.write(path.join(rootDir, "..", "outside-secret.txt"), "secret");
      const key = "..%2F..%2Fetc%2Fpasswd";
      const res = await supertest(buildApp()).get(
        `/storage/local/${key}?action=read&expires=1893456060&sig=${"0".repeat(64)}`
      );
      expect([400, 403]).toContain(res.status);
      expect(res.text).not.toContain("root:");
      await rm(path.join(rootDir, "..", "outside-secret.txt"), {force: true});
    });
  });

  it("PUT one byte over maxFileSize is 413 and stores nothing", async () => {
    const res = await supertest(buildApp(10))
      .put(await signed("write", "big.bin", "application/octet-stream"))
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.alloc(11, 1));
    expect(res.status).toBe(413);
    expect(await adapter.head({key: "big.bin"})).toBeNull();
  });

  it("defaults maxFileSize to 10 MB: one byte over is 413 and stores nothing", async () => {
    const res = await supertest(buildApp())
      .put(await signed("write", "default-big.bin", "application/octet-stream"))
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.alloc(10 * 1024 * 1024 + 1, 1));
    expect(res.status).toBe(413);
    expect(await adapter.head({key: "default-big.bin"})).toBeNull();
  });

  it("defaults maxFileSize to 10 MB: exactly 10 MB is accepted", async () => {
    await supertest(buildApp())
      .put(await signed("write", "default-ok.bin", "application/octet-stream"))
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.alloc(10 * 1024 * 1024, 1))
      .expect(200);
  });

  it("PUT of exactly maxFileSize is accepted", async () => {
    await supertest(buildApp(10))
      .put(await signed("write", "ok.bin", "application/octet-stream"))
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.alloc(10, 1))
      .expect(200);
    expect((await adapter.head({key: "ok.bin"}))?.size).toBe(10);
  });

  it("GET on a valid read url for a missing key is 404", async () => {
    await supertest(buildApp())
      .get(await signed("read", "missing.txt"))
      .expect(404);
  });

  it("answers 405 to other methods under the storage path", async () => {
    await supertest(buildApp()).delete("/storage/local/k.txt?sig=abc").expect(405);
  });

  it("overwrite:false refuses a write url for an existing key with 409", async () => {
    const strict = new LocalDiskStorageAdapter({
      overwrite: false,
      publicBaseUrl: BASE_URL,
      rootDir,
      signingSecret: "test-signing-secret",
    });
    await strict.put({body: Buffer.from("first"), key: "k.txt"});
    const res = await supertest(buildApp(undefined, strict))
      .put(await signed("write", "k.txt", "text/plain", strict))
      .set("Content-Type", "text/plain")
      .send(Buffer.from("second"))
      .expect(409);
    expect(res.body.title).toBe("Object already exists");
    expect((await strict.get({key: "k.txt"})).toString()).toBe("first");
  });

  it("overwrite:false lets only one of two parallel signed PUTs write", async () => {
    const strict = new LocalDiskStorageAdapter({
      overwrite: false,
      publicBaseUrl: BASE_URL,
      rootDir,
      signingSecret: "test-signing-secret",
    });
    const app = buildApp(undefined, strict);
    const put = async (body: string): Promise<number> =>
      (
        await supertest(app)
          .put(await signed("write", "race.txt", "text/plain", strict))
          .set("Content-Type", "text/plain")
          .send(Buffer.from(body))
      ).status;
    const statuses = await Promise.all([put("one"), put("two"), put("three")]);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(2);
  });

  it("overwrite defaults to true for signed PUT", async () => {
    await adapter.put({body: Buffer.from("first"), key: "k.txt"});
    await supertest(buildApp())
      .put(await signed("write", "k.txt", "text/plain"))
      .set("Content-Type", "text/plain")
      .send(Buffer.from("second"))
      .expect(200);
    expect((await adapter.get({key: "k.txt"})).toString()).toBe("second");
  });

  describe("raw bodies and logging", () => {
    const cases = [
      {body: '{"a":1}', contentType: "application/json", name: "valid json"},
      {body: '{"a":', contentType: "application/json", name: "malformed json"},
      {body: "a=1", contentType: "application/x-www-form-urlencoded", name: "urlencoded"},
    ];

    for (const {body, contentType, name} of cases) {
      it(`stores ${name} byte for byte`, async () => {
        const app = buildApp();
        await supertest(app)
          .put(await signed("write", "raw.bin", contentType))
          .set("Content-Type", contentType)
          .send(body)
          .expect(200);
        expect((await adapter.get({key: "raw.bin"})).toString()).toBe(body);
        const res = await supertest(app)
          .get(await signed("read", "raw.bin"))
          .buffer(true)
          .parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on("data", (c: Buffer) => chunks.push(c));
            r.on("end", () => cb(null, Buffer.concat(chunks)));
          })
          .expect(200);
        expect((res.body as Buffer).toString()).toBe(body);
      });
    }

    it("never logs the body, the sig or the storage path", async () => {
      const logs: string[] = [];
      const transport = new winston.transports.Stream({
        format: winston.format.json(),
        stream: new Writable({
          write(chunk, _encoding, callback) {
            logs.push(chunk.toString());
            callback();
          },
        }),
      });
      const app = buildApp();
      winstonLogger.add(transport);
      try {
        const writeUrl = await signed("write", "secret-name.json", "application/json");
        const sig = new URL(`${BASE_URL}${writeUrl}`).searchParams.get("sig") as string;
        await supertest(app)
          .put(writeUrl)
          .set("Content-Type", "application/json")
          .send('{"ssn":"123-45-6789"}')
          .expect(200);
        await supertest(app)
          .get(await signed("read", "secret-name.json"))
          .expect(200);

        const all = logs.join("\n");
        // Guard: the body really reached the server as text and was stored.
        expect((await adapter.get({key: "secret-name.json"})).toString()).toBe(
          '{"ssn":"123-45-6789"}'
        );
        expect(all).not.toContain("123-45-6789");
        expect(all).not.toContain(sig);
        expect(all).not.toContain("secret-name.json");
        expect(all).not.toContain("/storage/local");
      } finally {
        winstonLogger.remove(transport);
      }
    });
  });

  describe("response headers", () => {
    const fetchHeaders = async (contentType: string): Promise<Record<string, string>> => {
      const app = buildApp();
      await adapter.put({body: Buffer.from("x"), contentType, key: "f"});
      const res = await supertest(app)
        .get(await signed("read", "f"))
        .expect(200);
      return res.headers as Record<string, string>;
    };

    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]) {
      it(`serves ${type} inline with nosniff`, async () => {
        const headers = await fetchHeaders(type);
        expect(headers["x-content-type-options"]).toBe("nosniff");
        expect(headers["content-disposition"]).toStartWith("inline");
      });
    }

    for (const type of ["text/html", "image/svg+xml", "text/plain", "application/octet-stream"]) {
      it(`serves ${type} as an attachment with nosniff`, async () => {
        const headers = await fetchHeaders(type);
        expect(headers["x-content-type-options"]).toBe("nosniff");
        expect(headers["content-disposition"]).toStartWith("attachment");
      });
    }
  });
  it("read responses carry no-store and a sandbox CSP whatever the type", async () => {
    await adapter.put({
      body: Buffer.from("<script>1</script>"),
      contentType: "text/html",
      key: "h",
    });
    const res = await supertest(buildApp())
      .get(await signed("read", "h"))
      .expect(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers["content-security-policy"]).toBe("sandbox");
    expect(res.headers["content-disposition"]).toBe("attachment");
  });

  it("an image type with parameters is still matched for inline display", async () => {
    await adapter.put({body: Buffer.from("x"), contentType: "Image/PNG; charset=x", key: "p"});
    const res = await supertest(buildApp())
      .get(await signed("read", "p"))
      .expect(200);
    expect(res.headers["content-disposition"]).toBe("inline");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  describe("edge cases", () => {
    const EXPIRES = "1893456060";

    // Signs a key the adapter itself would refuse to sign, to reach the handler's key checks.
    const rawSigned = (action: "read" | "write", key: string, contentType = ""): string => {
      const sig = createHmac("sha256", "test-signing-secret")
        .update([action, key, EXPIRES, contentType].join("\n"))
        .digest("hex");
      return `/storage/local/${key}?action=${action}&expires=${EXPIRES}&sig=${sig}`;
    };

    class StreamOverrideAdapter extends LocalDiskStorageAdapter {
      constructor(
        root: string,
        private readonly makeStream: () => Readable
      ) {
        super({publicBaseUrl: BASE_URL, rootDir: root, signingSecret: "test-signing-secret"});
      }

      createReadStream(): Readable {
        return this.makeStream();
      }
    }

    it("passes requests outside the storage path to the next handler", async () => {
      const res = await supertest(buildApp()).get("/not-storage/k.txt");
      expect(res.status).toBe(404);
      expect(res.body.title).not.toBe("Invalid storage URL");
    });

    it("answers 400 when the key is not valid percent-encoding", async () => {
      const res = await supertest(buildApp()).get(
        `/storage/local/%E0%A4%A?action=read&expires=${EXPIRES}&sig=${"0".repeat(64)}`
      );
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Invalid storage key");
    });

    it("answers 400 to a correctly signed read of a non-canonical key", async () => {
      const res = await supertest(buildApp()).get(rawSigned("read", "a//b.txt"));
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Invalid storage key");
    });

    it("answers 400 to a correctly signed create-only write of a non-canonical key", async () => {
      const strict = new LocalDiskStorageAdapter({
        overwrite: false,
        publicBaseUrl: BASE_URL,
        rootDir,
        signingSecret: "test-signing-secret",
      });
      const res = await supertest(buildApp(undefined, strict))
        .put(rawSigned("write", "a//b.txt", "text/plain"))
        .set("Content-Type", "text/plain")
        .send(Buffer.from("x"));
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Invalid storage key");
    });

    // Signs `key` but sends `encodedPath`, so the handler decodes the path exactly once.
    const signedPath = (
      action: "read" | "write",
      key: string,
      encodedPath: string,
      contentType = ""
    ): string => {
      const sig = createHmac("sha256", "test-signing-secret")
        .update([action, key, EXPIRES, contentType].join("\n"))
        .digest("hex");
      return `/storage/local/${encodedPath}?action=${action}&expires=${EXPIRES}&sig=${sig}`;
    };

    describe("with a correct signature", () => {
      let outsideDir: string;

      beforeEach(async () => {
        outsideDir = await mkdtemp(path.join(tmpdir(), "terreno-local-app-outside-"));
        await writeFile(path.join(outsideDir, "secret.txt"), "OUTSIDE-SECRET");
        await symlink(outsideDir, path.join(rootDir, "link"));
        await symlink(path.join(outsideDir, "secret.txt"), path.join(rootDir, "file-link"));
      });

      afterEach(async () => {
        await rm(outsideDir, {force: true, recursive: true});
      });

      it("refuses a read whose path decodes to a parent traversal", async () => {
        const relative = path.relative(rootDir, path.join(outsideDir, "secret.txt"));
        const encoded = relative.split("/").map(encodeURIComponent).join("%2F");
        const res = await supertest(buildApp()).get(signedPath("read", relative, encoded));
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("OUTSIDE-SECRET");
      });

      it("refuses a read through a directory symlink that leaves rootDir", async () => {
        const res = await supertest(buildApp()).get(
          signedPath("read", "link/secret.txt", "link/secret.txt")
        );
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("OUTSIDE-SECRET");
      });

      it("refuses a read of a file symlink that points outside rootDir", async () => {
        const res = await supertest(buildApp()).get(signedPath("read", "file-link", "file-link"));
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("OUTSIDE-SECRET");
      });

      it("refuses a write through a directory symlink and writes nothing outside", async () => {
        const res = await supertest(buildApp())
          .put(signedPath("write", "link/planted.txt", "link/planted.txt", "text/plain"))
          .set("Content-Type", "text/plain")
          .send(Buffer.from("planted"));
        expect(res.status).toBe(400);
        expect(res.body.title).toBe("Invalid storage key");
        expect(await readdir(outsideDir)).toEqual(["secret.txt"]);
      });

      it("refuses a write over a file symlink and leaves its target unchanged", async () => {
        const res = await supertest(buildApp())
          .put(signedPath("write", "file-link", "file-link", "text/plain"))
          .set("Content-Type", "text/plain")
          .send(Buffer.from("overwritten"));
        expect(res.status).toBe(400);
        expect(await Bun.file(path.join(outsideDir, "secret.txt")).text()).toBe("OUTSIDE-SECRET");
      });
    });

    it("refuses a correctly signed write of a traversal key with overwrite on", async () => {
      const res = await supertest(buildApp())
        .put(signedPath("write", "../escape.txt", "..%2Fescape.txt", "text/plain"))
        .set("Content-Type", "text/plain")
        .send(Buffer.from("x"));
      expect(res.status).toBe(400);
      expect(await Bun.file(path.join(rootDir, "..", "escape.txt")).exists()).toBe(false);
    });

    it("decodes the path once: a double-encoded traversal names a literal file", async () => {
      await adapter.put({
        body: Buffer.from("literal"),
        contentType: "text/plain",
        key: "%2e%2e%2fx.txt",
      });
      const res = await supertest(buildApp()).get(
        signedPath("read", "%2e%2e%2fx.txt", "%252e%252e%252fx.txt")
      );
      expect(res.status).toBe(200);
      expect(res.text).toBe("literal");
    });

    it("a signature for one key does not open a key that differs only by encoding", async () => {
      await adapter.put({body: Buffer.from("x"), key: "a b.txt"});
      await adapter.put({body: Buffer.from("y"), key: "a%20b.txt"});
      const res = await supertest(buildApp()).get(signedPath("read", "a b.txt", "a%2520b.txt"));
      expect(res.status).toBe(403);
    });

    it("answers 500 Storage error when the adapter cannot store the upload", async () => {
      // A file where the metadata directory belongs makes the sidecar write fail.
      await writeFile(path.join(rootDir, ".terreno-meta"), "not a directory");
      const res = await supertest(buildApp())
        .put(await signed("write", "a.txt", "text/plain"))
        .set("Content-Type", "text/plain")
        .send(Buffer.from("x"));
      expect(res.status).toBe(500);
      expect(res.body.title).toBe("Storage error");
    });

    it("answers 413 when a chunked body without Content-Length grows past maxFileSize", async () => {
      const server = buildApp(10).listen(0);
      try {
        const {port} = server.address() as AddressInfo;
        const status = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              headers: {"Content-Type": "text/plain", "Transfer-Encoding": "chunked"},
              host: "127.0.0.1",
              method: "PUT",
              path: rawSigned("write", "chunked.bin", "text/plain"),
              port,
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            }
          );
          req.on("error", reject);
          req.write(Buffer.alloc(6, 1));
          req.write(Buffer.alloc(6, 1));
          req.end();
        });
        expect(status).toBe(413);
        expect(await adapter.head({key: "chunked.bin"})).toBeNull();
      } finally {
        server.close();
      }
    });

    it("answers 404 when the object disappears before it is streamed", async () => {
      await adapter.put({body: Buffer.from("x"), key: "gone.txt"});
      const racing = new StreamOverrideAdapter(rootDir, () => {
        const stream = new Readable({read: (): void => undefined});
        stream.destroy(new StorageNotFoundError("gone.txt"));
        return stream;
      });
      const res = await supertest(buildApp(undefined, racing)).get(
        await signed("read", "gone.txt", undefined, racing)
      );
      expect(res.status).toBe(404);
    });

    it("answers 500 when the stream fails before any byte is sent", async () => {
      await adapter.put({body: Buffer.from("x"), key: "broken.txt"});
      const failing = new StreamOverrideAdapter(rootDir, () => {
        const stream = new Readable({read: (): void => undefined});
        stream.destroy(new Error("disk error"));
        return stream;
      });
      const res = await supertest(buildApp(undefined, failing)).get(
        await signed("read", "broken.txt", undefined, failing)
      );
      expect(res.status).toBe(500);
    });

    it("drops the connection when the stream fails after bytes were sent", async () => {
      await adapter.put({body: Buffer.from("abcdef"), key: "partial.txt"});
      const partial = new StreamOverrideAdapter(rootDir, () => {
        let sent = false;
        return new Readable({
          read(): void {
            if (sent) {
              this.destroy(new Error("disk error"));
              return;
            }
            sent = true;
            this.push(Buffer.from("abc"));
          },
        });
      });
      const outcome = await supertest(buildApp(undefined, partial))
        .get(await signed("read", "partial.txt", undefined, partial))
        .then(
          () => "completed",
          () => "aborted"
        );
      expect(outcome).toBe("aborted");
    });
  });
});
