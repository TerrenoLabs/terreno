/**
 * Example adapters for SigningApp, for development and tests only. Objects are files under a data
 * directory and the sealing key is fixed for a given secret, so documents, queued mail (kept in
 * MongoDB by the plugin) and evidence all survive a process restart and stay verifiable.
 * Production needs a private bucket for `storage` and a KMS key for `signer` instead. Sensitive
 * mail is never logged; the in-memory mailbox exists for tests only.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import {mkdir, readFile, rm, writeFile} from "node:fs/promises";
import path from "node:path";
import {
  APIError,
  prepareSigningPdf,
  type SigningMailMessage,
  type SigningPorts,
  type SigningStoragePort,
} from "@terreno/api";

export interface ExampleSigningRuntime {
  /** Stops (or resumes) the mail provider accepting messages, as an outage would. */
  holdMail: (isHeld: boolean) => void;
  mailbox: SigningMailMessage[];
  ports: SigningPorts;
  /** Key id and PEM public key to pin when verifying evidence offline. */
  publicKey: {keyId: string; pem: string};
}

const isMissingFile = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** Create-only object storage on the local disk. Keys are hashed so they never form a path. */
const createFileStorage = (directory: string): Required<SigningStoragePort> => {
  const fileFor = (key: string): string =>
    path.join(directory, createHash("sha256").update(key).digest("hex"));
  return {
    delete: async (key) => {
      await rm(fileFor(key), {force: true});
    },
    get: async (key) => {
      try {
        return await readFile(fileFor(key));
      } catch (error) {
        if (isMissingFile(error)) {
          return undefined;
        }
        throw error;
      }
    },
    put: async (key, bytes) => {
      await mkdir(directory, {recursive: true});
      try {
        await writeFile(fileFor(key), bytes, {flag: "wx"});
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") {
          throw new APIError({status: 409, title: "Signing object already exists"});
        }
        throw error;
      }
    },
  };
};

// PKCS#8 wrapper for a raw 32-byte Ed25519 seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * The sealing key. `SIGNING_PRIVATE_KEY_PEM` supplies one; otherwise it is derived from the
 * secret, so the same development secret always yields the same key and old evidence still
 * verifies after a restart.
 */
const sealingKey = (secret: string): KeyObject => {
  const pem = process.env.SIGNING_PRIVATE_KEY_PEM;
  if (pem) {
    return createPrivateKey(pem);
  }
  const seed = createHmac("sha256", secret).update("signing:seal").digest();
  return createPrivateKey({
    format: "der",
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    type: "pkcs8",
  });
};

export const createExampleSigningRuntime = ({
  dataDirectory,
  secret,
}: {
  dataDirectory: string;
  secret: string;
}): ExampleSigningRuntime => {
  const storage = createFileStorage(dataDirectory);
  const mailbox: SigningMailMessage[] = [];
  const encryptionKey = createHmac("sha256", secret).update("signing:encrypt").digest();
  const macKey = createHmac("sha256", secret).update("signing:mac").digest();
  const privateKey = sealingKey(secret);
  const publicKey = createPublicKey(privateKey);
  const keyId = `example-${createHash("sha256")
    .update(publicKey.export({format: "der", type: "spki"}))
    .digest("hex")
    .slice(0, 16)}`;
  let isMailHeld = false;
  const ports: SigningPorts = {
    jobs: {enqueue: async () => {}},
    kms: {
      decrypt: async (ciphertext) => {
        const raw = Buffer.from(ciphertext, "base64");
        const decipher = createDecipheriv("aes-256-gcm", encryptionKey, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString();
      },
      encrypt: async (plaintext) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
        const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
      },
      mac: async (value) => createHmac("sha256", macKey).update(value).digest("hex"),
    },
    mail: {
      send: async (message) => {
        if (isMailHeld) {
          throw new APIError({status: 503, title: "Example mail provider is unavailable"});
        }
        mailbox.push(message);
      },
    },
    renderer: {
      prepare: async ({envelopeId}) => {
        const prepared = await prepareSigningPdf({envelopeId, storage});
        return {
          pages: prepared.pages.map(({height, sha256, width}) => ({height, sha256, width})),
        };
      },
    },
    signer: {
      sign: async (digest) => ({
        keyId,
        signature: sign(null, Buffer.from(digest), privateKey).toString("base64"),
      }),
    },
    storage,
  };
  return {
    holdMail: (isHeld) => {
      isMailHeld = isHeld;
    },
    mailbox,
    ports,
    publicKey: {keyId, pem: publicKey.export({format: "pem", type: "spki"}).toString()},
  };
};
