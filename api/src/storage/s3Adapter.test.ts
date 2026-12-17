import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";

import {storageAdapterContractCases} from "./adapterContract";
import {S3StorageAdapter} from "./s3Adapter";
import {StorageNotFoundError} from "./types";

const INSTALL_HINT =
  "S3StorageAdapter requires optional peer dependencies @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner. Install them with: bun add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner";

interface StoredObject {
  body: Buffer;
  contentType?: string;
  metadata?: Record<string, string>;
  updated: Date;
}

// An in-memory S3 client double. Argument and result shapes follow the AWS SDK v3 commands
// (Bucket/Key/Body, Contents/CommonPrefixes, ContinuationToken), flattened to one object
// argument per method.
const createS3Double = () => {
  const objects = new Map<string, StoredObject>();
  const noSuchKey = (): Error => Object.assign(new Error("NoSuchKey"), {name: "NoSuchKey"});
  const notFound = (): Error =>
    Object.assign(new Error("NotFound"), {
      $metadata: {httpStatusCode: 404},
      name: "NotFound",
    });

  return {
    deleteObject: mock(async ({Key}: {Bucket: string; Key: string}) => {
      objects.delete(Key);
      return {};
    }),
    getObject: mock(async ({Key}: {Bucket: string; Key: string}) => {
      const found = objects.get(Key);
      if (!found) {
        throw noSuchKey();
      }
      return {
        Body: {transformToByteArray: async () => new Uint8Array(found.body)},
        ContentLength: found.body.length,
        ContentType: found.contentType,
      };
    }),
    headObject: mock(async ({Key}: {Bucket: string; Key: string}) => {
      const found = objects.get(Key);
      if (!found) {
        throw notFound();
      }
      return {
        ContentLength: found.body.length,
        ContentType: found.contentType,
        LastModified: found.updated,
      };
    }),
    listObjects: mock(
      async ({
        Delimiter,
        Prefix,
      }: {
        Bucket: string;
        ContinuationToken?: string;
        Delimiter?: string;
        Prefix?: string;
      }) => {
        const prefix = Prefix ?? "";
        const contents: Array<Record<string, unknown>> = [];
        const prefixes = new Set<string>();
        for (const [key, value] of objects) {
          if (!key.startsWith(prefix)) {
            continue;
          }
          const rest = key.slice(prefix.length);
          const cut = Delimiter ? rest.indexOf(Delimiter) : -1;
          if (cut >= 0) {
            prefixes.add(prefix + rest.slice(0, cut + Delimiter!.length));
            continue;
          }
          contents.push({
            ContentType: value.contentType,
            Key: key,
            LastModified: value.updated,
            Size: value.body.length,
          });
        }
        return {
          CommonPrefixes: [...prefixes].map((p) => ({Prefix: p})),
          Contents: contents,
          IsTruncated: false,
        };
      }
    ),
    objects,
    presign: mock(async (_args: Record<string, unknown>) => "https://s3.example.test/signed?sig=1"),
    putObject: mock(
      async ({
        Body,
        ContentType,
        Key,
        Metadata,
      }: {
        Body: Buffer;
        Bucket: string;
        ContentType?: string;
        Key: string;
        Metadata?: Record<string, string>;
      }) => {
        objects.set(Key, {
          body: Buffer.from(Body),
          contentType: ContentType,
          metadata: Metadata,
          updated: new Date("2026-12-17T12:00:00Z"),
        });
        return {};
      }
    ),
  };
};

describe("S3StorageAdapter", () => {
  let double: ReturnType<typeof createS3Double>;

  const build = (): S3StorageAdapter => new S3StorageAdapter({bucket: "my-bucket", client: double});

  beforeEach(() => {
    double = createS3Double();
  });

  it("has id s3", () => {
    expect(build().id).toBe("s3");
  });

  for (const contractCase of storageAdapterContractCases()) {
    it(`conformance: ${contractCase.name}`, async () => {
      await contractCase.run(build());
    });
  }

  it("list follows continuation tokens across pages", async () => {
    const page = (keys: string[], token?: string) => ({
      Contents: keys.map((Key) => ({Key, LastModified: new Date(), Size: 1})),
      IsTruncated: token !== undefined,
      NextContinuationToken: token,
    });
    double.listObjects
      .mockResolvedValueOnce(page(["a", "b"], "tok-1") as never)
      .mockResolvedValueOnce(page(["c"]) as never);
    const result = await build().list({});
    expect(result.objects.map((o) => o.key)).toEqual(["a", "b", "c"]);
    expect(double.listObjects).toHaveBeenCalledTimes(2);
    const second = double.listObjects.mock.calls[1][0] as {ContinuationToken?: string};
    expect(second.ContinuationToken).toBe("tok-1");
  });

  it("objectUrl is s3://<bucket>/<key>", () => {
    expect(build().objectUrl({key: "k"})).toBe("s3://my-bucket/k");
  });

  it("getSignedUrl write calls presign with exactly the requested arguments", async () => {
    const url = await build().getSignedUrl({
      action: "write",
      contentType: "image/png",
      expiresInSeconds: 900,
      key: "k",
    });
    expect(url).toBe("https://s3.example.test/signed?sig=1");
    expect(double.presign).toHaveBeenCalledTimes(1);
    expect(double.presign.mock.calls[0][0]).toEqual({
      action: "write",
      contentType: "image/png",
      expiresInSeconds: 900,
      key: "k",
    });
  });

  it("head returns null when headObject rejects with name NotFound", async () => {
    double.headObject.mockRejectedValueOnce(
      Object.assign(new Error("nf"), {name: "NotFound"}) as never
    );
    expect(await build().head({key: "k"})).toBeNull();
  });

  it("head returns null when headObject rejects with HTTP status 404", async () => {
    double.headObject.mockRejectedValueOnce(
      Object.assign(new Error("gone"), {$metadata: {httpStatusCode: 404}, name: "Other"}) as never
    );
    expect(await build().head({key: "k"})).toBeNull();
  });

  it("head rethrows other errors", async () => {
    double.headObject.mockRejectedValueOnce(
      Object.assign(new Error("denied"), {
        $metadata: {httpStatusCode: 403},
        name: "Forbidden",
      }) as never
    );
    await expect(build().head({key: "k"})).rejects.toThrow("denied");
  });

  it("get rejects StorageNotFoundError when getObject rejects NoSuchKey", async () => {
    await expect(build().get({key: "missing"})).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it("delete resolves when deleteObject rejects NoSuchKey", async () => {
    double.deleteObject.mockRejectedValueOnce(
      Object.assign(new Error("nsk"), {name: "NoSuchKey"}) as never
    );
    await expect(build().delete({key: "missing"})).resolves.toBeUndefined();
  });

  it("throws the install hint when no client is given and the SDK cannot be resolved", () => {
    expect(() => new S3StorageAdapter({bucket: "b"})).toThrow(INSTALL_HINT);
  });
});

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
