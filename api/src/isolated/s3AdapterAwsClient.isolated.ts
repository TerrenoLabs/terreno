// Runs in its own process: it replaces the two optional AWS packages with `mock.module`, which
// would leak into the shared storage suites.
import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {Readable} from "node:stream";

import {S3StorageAdapter} from "../storage/s3Adapter";
import {StorageExistsError, StorageNotFoundError} from "../storage/types";

// These doubles replace the two optional AWS packages. They run after the install-hint case
// above, which needs the real (absent) packages, and are registered in beforeAll.
describe("S3StorageAdapter default AWS client", () => {
  const clientConfigs: Array<Record<string, unknown>> = [];
  const sent: Array<{input: Record<string, unknown>; name: string}> = [];
  const presigned: Array<{
    command: {input: Record<string, unknown>; name: string};
    options: unknown;
  }> = [];

  type SentCommand = {input: Record<string, unknown>; name: string};
  const defaultRespond = async (_command: SentCommand): Promise<unknown> => ({Contents: []});
  // Each test may replace what the fake client answers; beforeEach restores the default.
  let respond: (command: SentCommand) => Promise<unknown> = defaultRespond;

  const makeCommand = (name: string) =>
    class {
      readonly name = name;
      constructor(readonly input: Record<string, unknown>) {}
    };

  beforeAll(() => {
    class FakeS3Client {
      constructor(config: Record<string, unknown>) {
        clientConfigs.push(config);
      }
      async send(command: {input: Record<string, unknown>; name: string}): Promise<unknown> {
        sent.push(command);
        return respond(command);
      }
    }
    mock.module("@aws-sdk/client-s3", () => ({
      DeleteObjectCommand: makeCommand("DeleteObject"),
      GetObjectCommand: makeCommand("GetObject"),
      HeadObjectCommand: makeCommand("HeadObject"),
      ListObjectsV2Command: makeCommand("ListObjectsV2"),
      PutObjectCommand: makeCommand("PutObject"),
      S3Client: FakeS3Client,
    }));
    mock.module("@aws-sdk/s3-request-presigner", () => ({
      getSignedUrl: async (
        _client: unknown,
        command: {input: Record<string, unknown>; name: string},
        options: unknown
      ) => {
        presigned.push({command, options});
        return "https://signed.example.test/x";
      },
    }));
  });

  beforeEach(() => {
    clientConfigs.length = 0;
    sent.length = 0;
    presigned.length = 0;
    respond = defaultRespond;
  });

  it("passes region, endpoint, forcePathStyle and credentials to the S3 client", () => {
    const credentials = {accessKeyId: "AKIA", secretAccessKey: "secret"};
    new S3StorageAdapter({
      bucket: "b",
      credentials,
      endpoint: "http://127.0.0.1:9000",
      forcePathStyle: true,
      region: "auto",
    });
    expect(clientConfigs).toHaveLength(1);
    expect(clientConfigs[0].region).toBe("auto");
    expect(clientConfigs[0].endpoint).toBe("http://127.0.0.1:9000");
    expect(clientConfigs[0].forcePathStyle).toBe(true);
    expect(clientConfigs[0].credentials).toEqual(credentials);
  });

  it("builds a client with only a bucket for plain AWS S3", () => {
    expect(() => new S3StorageAdapter({bucket: "b", region: "us-east-1"})).not.toThrow();
    expect(clientConfigs[0].region).toBe("us-east-1");
    expect(clientConfigs[0].endpoint).toBeUndefined();
  });

  it("maps head, delete and put to the matching commands with bucket and key", async () => {
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    await adapter.head({key: "a/b.txt"});
    await adapter.delete({key: "a/b.txt"});
    await adapter.put({body: Buffer.from("hi"), contentType: "text/plain", key: "a/b.txt"});
    const byName = (name: string) => sent.find((c) => c.name === name);
    expect(byName("HeadObject")?.input).toMatchObject({Bucket: "my-bucket", Key: "a/b.txt"});
    expect(byName("DeleteObject")?.input).toMatchObject({Bucket: "my-bucket", Key: "a/b.txt"});
    expect(byName("PutObject")?.input).toMatchObject({
      Bucket: "my-bucket",
      ContentType: "text/plain",
      Key: "a/b.txt",
    });
  });

  it("maps list to ListObjectsV2 with the bucket and prefix", async () => {
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    await adapter.list({prefix: "docs/"});
    const call = sent.find((c) => c.name === "ListObjectsV2");
    expect(call?.input).toMatchObject({Bucket: "my-bucket", Prefix: "docs/"});
  });

  it("presigns a write with PutObject and a read with GetObject, using the expiry", async () => {
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    const write = await adapter.getSignedUrl({
      action: "write",
      contentType: "image/png",
      expiresInSeconds: 600,
      key: "k",
    });
    const read = await adapter.getSignedUrl({action: "read", expiresInSeconds: 300, key: "k"});
    expect(write).toBe("https://signed.example.test/x");
    expect(read).toBe("https://signed.example.test/x");
    expect(presigned[0].command.name).toBe("PutObject");
    expect(presigned[0].command.input).toMatchObject({
      Bucket: "my-bucket",
      ContentType: "image/png",
      Key: "k",
    });
    expect(presigned[0].options).toEqual({expiresIn: 600});
    expect(presigned[1].command.name).toBe("GetObject");
    expect(presigned[1].command.input).toMatchObject({Bucket: "my-bucket", Key: "k"});
    expect(presigned[1].options).toEqual({expiresIn: 300});
  });
  it("streams a piped GetObject body through createReadStream", async () => {
    respond = async () => ({Body: Readable.from([Buffer.from("piped")])});
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    const chunks: Buffer[] = [];
    for await (const chunk of adapter.createReadStream({key: "a.txt"})) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks).toString()).toBe("piped");
    expect(sent[0]).toMatchObject({input: {Bucket: "my-bucket", Key: "a.txt"}, name: "GetObject"});
  });

  it("fails the read stream when the piped body errors", async () => {
    respond = async () => ({
      Body: new Readable({
        read(): void {
          this.destroy(new Error("socket reset"));
        },
      }),
    });
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    const stream = adapter.createReadStream({key: "a.txt"});
    const error = await new Promise<unknown>((resolve) => {
      stream.on("error", resolve);
      stream.resume();
    });
    expect(String(error)).toContain("socket reset");
  });

  it("fails the read stream with StorageNotFoundError when GetObject answers NoSuchKey", async () => {
    respond = async () => {
      throw Object.assign(new Error("NoSuchKey"), {name: "NoSuchKey"});
    };
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    const stream = adapter.createReadStream({key: "missing.txt"});
    const error = await new Promise<unknown>((resolve) => {
      stream.on("error", resolve);
      stream.resume();
    });
    expect(error).toBeInstanceOf(StorageNotFoundError);
  });

  it("reads a GetObject body for get and reports head defaults", async () => {
    respond = async (command) =>
      command.name === "GetObject"
        ? {Body: {transformToByteArray: async () => new Uint8Array(Buffer.from("bytes"))}}
        : {};
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    expect((await adapter.get({key: "a.txt"})).toString()).toBe("bytes");
    const head = await adapter.head({key: "a.txt"});
    expect(head?.size).toBe(0);
    expect(head?.key).toBe("a.txt");
    expect(adapter.objectUrl({key: "a.txt"})).toBe("s3://my-bucket/a.txt");
  });

  it("sends IfNoneMatch on putCreateOnly and maps a 412 to StorageExistsError", async () => {
    const adapter = new S3StorageAdapter({bucket: "my-bucket", region: "us-east-1"});
    await adapter.putCreateOnly({body: Buffer.from("x"), key: "new.txt"});
    expect(sent[0]).toMatchObject({input: {IfNoneMatch: "*", Key: "new.txt"}, name: "PutObject"});
    respond = async () => {
      throw Object.assign(new Error("PreconditionFailed"), {$metadata: {httpStatusCode: 412}});
    };
    await expect(
      adapter.putCreateOnly({body: Buffer.from("x"), key: "new.txt"})
    ).rejects.toBeInstanceOf(StorageExistsError);
  });
});
