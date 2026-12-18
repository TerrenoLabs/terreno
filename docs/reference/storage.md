# Storage adapters

`@terreno/api` defines one `StorageAdapter` contract for object storage and ships four implementations. Pick one per app; code that stores files takes any adapter.

## Adapters

| Adapter | Use | Needs |
| --- | --- | --- |
| `MemoryStorageAdapter` | Tests | nothing |
| `LocalDiskStorageAdapter` | Local development | `rootDir`, `publicBaseUrl`, `signingSecret`; mount `LocalStorageApp` |
| `GcsStorageAdapter` | Google Cloud Storage | optional peer `@google-cloud/storage` |
| `S3StorageAdapter` | AWS S3, R2, MinIO | optional peers `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` |

Importing `@terreno/api` never loads a vendor SDK. An adapter loads its SDK when constructed and throws an install hint if it is missing. Pass a ready `storage` (GCS) or `client` (S3) to skip loading.

## Contract

```typescript
interface StorageAdapter {
  readonly id: string;
  createReadStream({key}): Readable;
  delete({key}): Promise<void>;
  get({key}): Promise<Buffer>;               // throws StorageNotFoundError
  getSignedUrl({action, contentType?, expiresInSeconds, key}): Promise<string>;
  head({key}): Promise<StorageObject | null>;
  list({delimiter?, prefix?}): Promise<StorageListResult>;
  objectUrl({key}): string;                  // unsigned locator, not necessarily fetchable
  put({body, contentType?, key, metadata?}): Promise<void>;
  putCreateOnly?({body, contentType?, key, metadata?}): Promise<void>; // optional, see below
}
```

`assertValidStorageKey(key)` rejects empty keys, path traversal and other unsafe keys; every adapter calls it. `StorageNotFoundError` names the missing key.

`putCreateOnly` is an optional atomic create-only write: it throws `StorageExistsError` (code `EEXIST`) when the key is taken instead of replacing the object. All built-in adapters have it. Request links accept uploads from outside the app, so `DocumentStorageApp` refuses to issue one (400 "Storage cannot receive uploads") when the adapter lacks it. A custom adapter that wants request links implements it with a conditional write, such as an `If-None-Match: *` PUT or a hard link.

## Options

### `GcsStorageAdapter`

| Option | Meaning |
| --- | --- |
| `bucketName` | Bucket to use (required) |
| `storage` | A ready `@google-cloud/storage` client; skips loading the peer |
| `storageOptions` | Passed to `new Storage(...)` (project, credentials) |
| `loadModule` | Replaces the peer loader; for tests |

### `S3StorageAdapter`

| Option | Meaning |
| --- | --- |
| `bucket` | Bucket to use (required) |
| `client` | A ready client; skips loading the AWS peers |
| `clientOptions` | Merged into the AWS `S3Client` config |
| `credentials` | `{accessKeyId, secretAccessKey, sessionToken?}` |
| `endpoint` | Custom endpoint for R2, MinIO and other S3-compatible stores |
| `forcePathStyle` | Path-style addressing; MinIO needs it |
| `region` | AWS region |

### `LocalDiskStorageAdapter`

| Option | Meaning |
| --- | --- |
| `rootDir` | Directory objects are written under (required) |
| `publicBaseUrl` | Origin signed URLs point at, e.g. `http://localhost:4000` (required) |
| `signingSecret` | HMAC secret for signed URLs (required) |
| `basePath` | Mount path of `LocalStorageApp`; default `/storage/local` |
| `overwrite` | Whether a signed write may replace an existing object; default `true`. When `false` the write gets 409 |

### `LocalStorageApp`

| Option | Meaning |
| --- | --- |
| `adapter` | The `LocalDiskStorageAdapter` to serve (required) |
| `maxFileSize` | Largest accepted `PUT` body in bytes; default 10 MB. Larger bodies get 413 |

## Local disk

```typescript
const adapter = new LocalDiskStorageAdapter({
  publicBaseUrl: "http://localhost:4000",
  rootDir: "./.storage",
  signingSecret: process.env.STORAGE_SIGNING_SECRET!,
});
new TerrenoApp({userModel: User}).addMiddleware(new LocalStorageApp({adapter}).mount);
```

`LocalStorageApp.mount` serves signed `GET` and `PUT` URLs under `basePath` before body parsing and request logging, so signatures and keys are not logged. A bad or expired signature gets 403. Not for production.

## Signed URL lifetimes

`getSignedUrl({action, expiresInSeconds, key})` takes the lifetime from the caller; no adapter sets a default or a cap, so the caller picks it. Keep it short: tens of seconds to a few minutes for a download the user clicks now, a few minutes for an upload they are about to start. GCS and S3 enforce the expiry in the vendor URL; the local disk adapter signs an `expires` timestamp and rejects it after that time. Pass `contentType` for `write` URLs: the client must then send the same `Content-Type` header. `MemoryStorageAdapter` URLs are placeholders and never expire.

## Bucket CORS for browser uploads

A browser `PUT` to a signed URL on another origin needs CORS on the bucket (GCS and S3; the local disk app is same-origin in development). Allow your web origin, the `PUT` and `GET` methods, and the `Content-Type` request header, and expose `ETag` if you read it. Example S3 rule:

```json
[{"AllowedOrigins": ["https://app.example.com"], "AllowedMethods": ["GET", "PUT"],
  "AllowedHeaders": ["Content-Type"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600}]
```

## Key rules

Keys are `/`-separated paths. `assertValidStorageKey` rejects a key that is empty, longer than 1024 characters, starts with `/`, contains a backslash or a control character (U+0000–U+001F, U+007F), or has an empty, `.` or `..` segment. One trailing `/` is allowed and marks a folder. Every adapter applies the same rules, so one key never names two objects. The local disk adapter also refuses any path that passes through a symlink, so a link inside the root cannot read, write or delete outside it. Build keys from ids you generate (for example `documents/<id>/<version>`), never from raw user file names.

## Writing your own adapter

1. Implement `StorageAdapter` and set a unique `id`.
2. Call `assertValidStorageKey` first in every method that takes a key.
3. `get` throws `StorageNotFoundError` for a missing key; `head` returns `null`; `delete` of a missing key succeeds.
4. `list` honors `prefix` and `delimiter`.
5. `getSignedUrl` embeds the expiry and, for `write`, the `contentType`.
6. Load any vendor SDK inside the constructor, not at import time, and throw an install hint when it is missing.
7. Prove it with the contract cases below.

## Testing an adapter

```typescript
import {storageAdapterContractCases} from "@terreno/api/testing";

for (const testCase of storageAdapterContractCases()) {
  it(testCase.name, async () => testCase.run(new MyAdapter()));
}
```

Each case expects an empty adapter and throws on failure.
