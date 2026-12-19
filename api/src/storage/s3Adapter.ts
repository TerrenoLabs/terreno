import {PassThrough, type Readable} from "node:stream";
import {DateTime} from "luxon";
import {APIError} from "../errors";

import {assertValidStorageKey} from "./keys";
import {
  type StorageAdapter,
  StorageExistsError,
  type StorageListResult,
  StorageNotFoundError,
  type StorageObject,
} from "./types";

const INSTALL_HINT =
  "S3StorageAdapter requires optional peer dependencies @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner. Install them with: bun add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner";

interface S3Body {
  pipe?: (destination: NodeJS.WritableStream) => unknown;
  on?: (event: string, listener: (error: Error) => void) => unknown;
  transformToByteArray?: () => Promise<Uint8Array>;
}

interface S3ObjectInfo {
  ContentLength?: number;
  ContentType?: string;
  LastModified?: Date;
}

interface S3ListedObject {
  ContentType?: string;
  Key?: string;
  LastModified?: Date;
  Size?: number;
}

/** The S3 operations the adapter uses, one object argument each, shaped like the AWS SDK v3. */
export interface S3LikeClient {
  deleteObject: (args: {Bucket: string; Key: string}) => Promise<unknown>;
  getObject: (args: {Bucket: string; Key: string}) => Promise<S3ObjectInfo & {Body?: S3Body}>;
  headObject: (args: {Bucket: string; Key: string}) => Promise<S3ObjectInfo>;
  listObjects: (args: {
    Bucket: string;
    ContinuationToken?: string;
    Delimiter?: string;
    Prefix?: string;
  }) => Promise<{
    CommonPrefixes?: Array<{Prefix?: string}>;
    Contents?: S3ListedObject[];
    IsTruncated?: boolean;
    NextContinuationToken?: string;
  }>;
  presign: (args: {
    action: "read" | "write";
    contentType?: string;
    expiresInSeconds: number;
    key: string;
  }) => Promise<string>;
  putObject: (args: {
    Body: Buffer;
    Bucket: string;
    ContentType?: string;
    IfNoneMatch?: string;
    Key: string;
    Metadata?: Record<string, string>;
  }) => Promise<unknown>;
}

export interface S3StorageAdapterOptions {
  bucket: string;
  /** A ready client. When set, the optional peers are never loaded. */
  client?: S3LikeClient;
  /** Extra options merged into the AWS `S3Client` config. */
  clientOptions?: Record<string, unknown>;
  credentials?: {accessKeyId: string; secretAccessKey: string; sessionToken?: string};
  /** Custom endpoint for R2, MinIO and other S3-compatible stores. */
  endpoint?: string;
  /** Path-style addressing, needed by MinIO. */
  forcePathStyle?: boolean;
  region?: string;
}

type AwsArgs = Record<string, unknown>;
type AwsCommand = object;
type AwsCommandClass = new (args: AwsArgs) => AwsCommand;

/** The slice of the optional AWS SDK packages this adapter calls, typed here because they may be absent. */
interface AwsSdkModule {
  DeleteObjectCommand: AwsCommandClass;
  GetObjectCommand: AwsCommandClass;
  HeadObjectCommand: AwsCommandClass;
  ListObjectsV2Command: AwsCommandClass;
  PutObjectCommand: AwsCommandClass;
  S3Client: new (
    options: Record<string, unknown>
  ) => {send: (command: AwsCommand) => Promise<never>};
}

interface AwsPresignerModule {
  getSignedUrl: (
    client: InstanceType<AwsSdkModule["S3Client"]>,
    command: AwsCommand,
    options: {expiresIn: number}
  ) => Promise<string>;
}

const isNotFound = (error: unknown): boolean => {
  const err = error as {$metadata?: {httpStatusCode?: number}; name?: string} | null;
  return (
    err?.name === "NoSuchKey" || err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404
  );
};

const toIso = (date: Date | undefined): string =>
  date && DateTime.fromJSDate(date).isValid
    ? (DateTime.fromJSDate(date).toUTC().toISO() as string)
    : (DateTime.utc().toISO() as string);

/** Builds a flat client over the AWS SDK v3 packages. Throws when they are not installed. */
const createAwsClient = (
  bucket: string,
  clientOptions: Record<string, unknown> | undefined
): S3LikeClient => {
  let s3: AwsSdkModule;
  let presigner: AwsPresignerModule;
  try {
    s3 = require("@aws-sdk/client-s3");
    presigner = require("@aws-sdk/s3-request-presigner");
  } catch (error) {
    throw new APIError({cause: error, status: 500, title: INSTALL_HINT});
  }
  const sdk = new s3.S3Client(clientOptions ?? {});
  return {
    deleteObject: (args) => sdk.send(new s3.DeleteObjectCommand(args)),
    getObject: (args) => sdk.send(new s3.GetObjectCommand(args)),
    headObject: (args) => sdk.send(new s3.HeadObjectCommand(args)),
    listObjects: (args) => sdk.send(new s3.ListObjectsV2Command(args)),
    presign: ({action, contentType, expiresInSeconds, key}) => {
      const command =
        action === "write"
          ? new s3.PutObjectCommand({
              Bucket: bucket,
              ContentType: contentType,
              Key: key,
            })
          : new s3.GetObjectCommand({Bucket: bucket, Key: key});
      return presigner.getSignedUrl(sdk, command, {expiresIn: expiresInSeconds});
    },
    putObject: (args) => sdk.send(new s3.PutObjectCommand(args)),
  };
};

/** S3-compatible adapter. `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` are optional peers. */
export class S3StorageAdapter implements StorageAdapter {
  readonly id = "s3";

  private readonly bucket: string;
  private readonly client: S3LikeClient;

  constructor({
    bucket,
    client,
    clientOptions,
    credentials,
    endpoint,
    forcePathStyle,
    region,
  }: S3StorageAdapterOptions) {
    this.bucket = bucket;
    const config: Record<string, unknown> = {...clientOptions};
    if (region !== undefined) {
      config.region = region;
    }
    if (endpoint !== undefined) {
      config.endpoint = endpoint;
    }
    if (forcePathStyle !== undefined) {
      config.forcePathStyle = forcePathStyle;
    }
    if (credentials !== undefined) {
      config.credentials = credentials;
    }
    this.client = client ?? createAwsClient(bucket, config);
  }

  createReadStream({key}: {key: string}): Readable {
    assertValidStorageKey(key);
    const out = new PassThrough();
    this.client
      .getObject({Bucket: this.bucket, Key: key})
      .then(async ({Body}) => {
        if (Body?.pipe) {
          Body.on?.("error", (error) => out.destroy(error));
          Body.pipe(out);
          return;
        }
        out.end(Buffer.from((await Body?.transformToByteArray?.()) ?? []));
      })
      .catch((error) => {
        out.destroy(isNotFound(error) ? new StorageNotFoundError(key) : error);
      });
    return out;
  }

  async delete({key}: {key: string}): Promise<void> {
    assertValidStorageKey(key);
    try {
      await this.client.deleteObject({Bucket: this.bucket, Key: key});
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
  }

  async get({key}: {key: string}): Promise<Buffer> {
    assertValidStorageKey(key);
    try {
      const {Body} = await this.client.getObject({Bucket: this.bucket, Key: key});
      return Buffer.from((await Body?.transformToByteArray?.()) ?? []);
    } catch (error) {
      throw isNotFound(error) ? new StorageNotFoundError(key) : error;
    }
  }

  async getSignedUrl(args: {
    action: "read" | "write";
    contentType?: string;
    expiresInSeconds: number;
    key: string;
  }): Promise<string> {
    assertValidStorageKey(args.key);
    return this.client.presign(args);
  }

  async head({key}: {key: string}): Promise<StorageObject | null> {
    assertValidStorageKey(key);
    try {
      const info = await this.client.headObject({Bucket: this.bucket, Key: key});
      return {
        contentType: info.ContentType,
        key,
        size: info.ContentLength ?? 0,
        updated: toIso(info.LastModified),
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async list({
    delimiter,
    prefix,
  }: {
    delimiter?: string;
    prefix?: string;
  }): Promise<StorageListResult> {
    const objects: StorageObject[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.listObjects({
        Bucket: this.bucket,
        ContinuationToken: token,
        Delimiter: delimiter || undefined,
        Prefix: prefix || undefined,
      });
      for (const item of page.Contents ?? []) {
        // A folder marker is an empty object whose key ends in the delimiter.
        if (!item.Key || (delimiter && item.Key.endsWith(delimiter))) {
          continue;
        }
        objects.push({
          contentType: item.ContentType,
          key: item.Key,
          size: item.Size ?? 0,
          updated: toIso(item.LastModified),
        });
      }
      for (const common of page.CommonPrefixes ?? []) {
        if (common.Prefix) {
          prefixes.push(common.Prefix);
        }
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return {objects, prefixes};
  }

  objectUrl({key}: {key: string}): string {
    return `s3://${this.bucket}/${key}`;
  }

  async put(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    assertValidStorageKey(args.key);
    await this.client.putObject(this.putArgs(args));
  }

  /** Create-only write (`If-None-Match: *`): throws `StorageExistsError` when the key is taken. */
  async putCreateOnly(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    assertValidStorageKey(args.key);
    try {
      await this.client.putObject({...this.putArgs(args), IfNoneMatch: "*"});
    } catch (error) {
      const failure = error as {$metadata?: {httpStatusCode?: number}; name?: string};
      if (failure.$metadata?.httpStatusCode === 412 || failure.name === "PreconditionFailed") {
        throw new StorageExistsError(args.key);
      }
      throw error;
    }
  }

  private putArgs({
    body,
    contentType,
    key,
    metadata,
  }: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): {
    Body: Buffer;
    Bucket: string;
    ContentType?: string;
    Key: string;
    Metadata?: Record<string, string>;
  } {
    return {
      Body: body,
      Bucket: this.bucket,
      ContentType: contentType,
      Key: key,
      Metadata: metadata,
    };
  }
}
