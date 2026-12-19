/**
 * Example adapters for SigningApp. Objects live in memory and the signing key is ephemeral, so a
 * restart loses both: replace `storage` (a private bucket) and `signer` (a KMS key) before
 * production. Sensitive mail is never logged; the in-memory mailbox exists for tests only.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import {
  prepareSigningPdf,
  type SigningMailMessage,
  type SigningPorts,
  type SigningStoragePort,
} from "@terreno/api";

export interface ExampleSigningRuntime {
  mailbox: SigningMailMessage[];
  ports: SigningPorts;
}

const createStorage = (): Required<SigningStoragePort> => {
  const objects = new Map<string, Buffer>();
  return {
    delete: async (key) => {
      objects.delete(key);
    },
    get: async (key) => objects.get(key),
    put: async (key, bytes) => {
      if (objects.has(key)) {
        throw new Error(`object ${key} already exists`);
      }
      objects.set(key, Buffer.from(bytes));
    },
  };
};

export const createExampleSigningRuntime = (secret: string): ExampleSigningRuntime => {
  const storage = createStorage();
  const mailbox: SigningMailMessage[] = [];
  const encryptionKey = createHmac("sha256", secret).update("signing:encrypt").digest();
  const macKey = createHmac("sha256", secret).update("signing:mac").digest();
  const {privateKey} = generateKeyPairSync("ed25519");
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
        mailbox.push(message);
      },
    },
    renderer: {
      prepare: async ({envelopeId}) => {
        const prepared = await prepareSigningPdf({envelopeId, storage});
        return {pages: prepared.pages.map(({height, width}) => ({height, width}))};
      },
    },
    signer: {
      sign: async (digest) => ({
        keyId: "example-ephemeral",
        signature: sign(null, Buffer.from(digest), privateKey).toString("base64"),
      }),
    },
    storage,
  };
  return {mailbox, ports};
};
