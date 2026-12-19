import {createCipheriv, createDecipheriv, createHmac, randomBytes} from "node:crypto";
import type {SigningPorts} from "../contracts";

// A one-page PDF with no fields, enough for a port that does not parse it.
export const FIXTURE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
);

export interface FixtureSentMail {
  deliveryId?: string;
  to: string;
  code?: string;
  invitation?: string;
}

export interface FixtureSigningPorts {
  ports: SigningPorts;
  /** Everything the mail port was asked to send, in order. */
  outbox: FixtureSentMail[];
  /** Simulates the browser's PUT to the scoped upload target returned by `start`. */
  stageUpload: (envelopeId: string, bytes: Buffer) => Promise<void>;
  /** Reads an object the plugin wrote to the storage port, for assertions on sealed output. */
  readStored: (key: string) => Buffer | undefined;
}

/**
 * In-memory, test-only adapters. Production wiring is T8; T1 proves the plugin
 * drives all five ports through HTTP and fails closed when one is missing.
 */
export const createFixtureSigningPorts = (): FixtureSigningPorts => {
  const objects = new Map<string, Buffer>();
  const outbox: FixtureSentMail[] = [];
  const key = randomBytes(32);
  const macKey = randomBytes(32);
  const ports = {
    jobs: {
      enqueue: async (_job: unknown): Promise<void> => {},
    },
    kms: {
      decrypt: async (ciphertext: string): Promise<string> => {
        const raw = Buffer.from(ciphertext, "base64");
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString();
      },
      encrypt: async (plaintext: string): Promise<string> => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
      },
      mac: async (value: string): Promise<string> =>
        createHmac("sha256", macKey).update(value).digest("hex"),
    },
    mail: {
      send: async (message: FixtureSentMail): Promise<void> => {
        outbox.push(message);
      },
    },
    renderer: {
      prepare: async (): Promise<{pages: {height: number; width: number}[]}> => ({
        pages: [{height: 792, width: 612}],
      }),
    },
    signer: {
      sign: async (digest: string): Promise<{keyId: string; signature: string}> => ({
        keyId: "fixture-key-1",
        signature: `fixture-signature:${digest}`,
      }),
    },
    storage: {
      get: async (key: string): Promise<Buffer | undefined> => objects.get(key),
      put: async (key: string, bytes: Buffer): Promise<void> => {
        objects.set(key, bytes);
      },
    },
  } as unknown as SigningPorts;
  return {
    outbox,
    ports,
    readStored: (key) => objects.get(key),
    stageUpload: async (envelopeId, bytes) => {
      await (
        ports as unknown as {storage: {put: (k: string, b: Buffer) => Promise<void>}}
      ).storage.put(`staging/${envelopeId}`, bytes);
    },
  };
};
