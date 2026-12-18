// Runs in its own process: it replaces the two optional AWS packages with `mock.module`, which
// would leak into the shared storage suites.
import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";

import {S3StorageAdapter} from "../storage/s3Adapter";

// These doubles replace the two optional AWS packages. They run after the install-hint case
// above, which needs the real (absent) packages, and are registered in beforeAll.
describe("S3StorageAdapter default AWS client", () => {
  const clientConfigs: Array<Record<string, unknown>> = [];
  const sent: Array<{input: Record<string, unknown>; name: string}> = [];
  const presigned: Array<{
    command: {input: Record<string, unknown>; name: string};
    options: unknown;
  }> = [];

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
        return {Contents: []};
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
});
