import path from "node:path";
import {LocalDiskStorageAdapter, type StorageAdapter} from "@terreno/api";

const DEV_SIGNING_SECRET = "terreno-example-local-storage-secret";

/**
 * The adapter the example app hands to `DocumentStorageApp`. With a bucket or in production it
 * returns `undefined`, so Documents keep using the lazy GCS adapter (and answer 503 when no
 * bucket is set). Everywhere else files go to local disk so sharing works out of the box.
 */
export const storageAdapterFromEnv = (env: NodeJS.ProcessEnv): StorageAdapter | undefined => {
  if (env.GCS_BUCKET || env.NODE_ENV === "production") {
    return undefined;
  }
  return new LocalDiskStorageAdapter({
    publicBaseUrl: env.PUBLIC_API_URL ?? `http://localhost:${env.PORT ?? "4000"}`,
    rootDir: env.LOCAL_STORAGE_DIR ?? path.resolve(import.meta.dir, "../../../.devdata/storage"),
    signingSecret: env.LOCAL_STORAGE_SIGNING_SECRET ?? DEV_SIGNING_SECRET,
  });
};
