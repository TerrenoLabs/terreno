import path from "node:path";
import {APIError, LocalDiskStorageAdapter, type StorageAdapter} from "@terreno/api";

const DEV_SIGNING_SECRET = "terreno-example-local-storage-secret";
const LOCAL_NODE_ENVS = new Set([undefined, "", "development", "test"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isLoopbackUrl = (url: string): boolean => {
  try {
    const {hostname} = new URL(url);
    return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
  } catch {
    return false;
  }
};

/**
 * The adapter the example app hands to `DocumentStorageApp`. With a bucket, or outside a local
 * environment, it returns `undefined`, so Documents keep using the lazy GCS adapter (and answer
 * 503 when no bucket is set). Locally, files go to disk so sharing works out of the box. The
 * public development signing secret is only used when the API is served from a loopback
 * address; anywhere else a missing `LOCAL_STORAGE_SIGNING_SECRET` stops the server.
 */
export const storageAdapterFromEnv = (env: NodeJS.ProcessEnv): StorageAdapter | undefined => {
  if (env.GCS_BUCKET || !LOCAL_NODE_ENVS.has(env.NODE_ENV)) {
    return undefined;
  }
  const publicBaseUrl = env.PUBLIC_API_URL ?? `http://localhost:${env.PORT ?? "4000"}`;
  if (!env.LOCAL_STORAGE_SIGNING_SECRET && !isLoopbackUrl(publicBaseUrl)) {
    throw new APIError({
      status: 500,
      title:
        "LOCAL_STORAGE_SIGNING_SECRET is required when local disk storage is served from a non-loopback PUBLIC_API_URL",
    });
  }
  return new LocalDiskStorageAdapter({
    publicBaseUrl,
    rootDir: env.LOCAL_STORAGE_DIR ?? path.resolve(import.meta.dir, "../../../.devdata/storage"),
    signingSecret: env.LOCAL_STORAGE_SIGNING_SECRET ?? DEV_SIGNING_SECRET,
  });
};
