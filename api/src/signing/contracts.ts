/**
 * Ports the signing plugin drives. The host supplies production adapters; the plugin fails
 * closed at construction when any of them is missing.
 */

export interface SigningPageSize {
  height: number;
  width: number;
}

export interface SigningStoragePort {
  get: (key: string) => Promise<Buffer | undefined>;
  put: (key: string, bytes: Buffer) => Promise<void>;
}

export interface SigningRendererPort {
  prepare: (input: {bytes: Buffer; envelopeId: string}) => Promise<{pages: SigningPageSize[]}>;
}

export interface SigningSignerPort {
  sign: (digest: string) => Promise<{keyId: string; signature: string}>;
}

export interface SigningMailMessage {
  /** Stable per queued message; the provider must treat it as an idempotency key. */
  deliveryId: string;
  to: string;
  /** Opaque invitation token for the recipient's link. */
  invitation?: string;
  /** Six-digit verification code. */
  code?: string;
}

export interface SigningMailPort {
  send: (message: SigningMailMessage) => Promise<void>;
}

/** Seals outbox payloads and keys code digests with a secret that never enters the database. */
export interface SigningKmsPort {
  decrypt: (ciphertext: string) => Promise<string>;
  encrypt: (plaintext: string) => Promise<string>;
  /** Keyed digest (HMAC) of a value under a KMS-held key. */
  mac: (value: string) => Promise<string>;
}

export interface SigningJobsPort {
  enqueue: (job: {envelopeId: string; kind: string}) => Promise<void>;
}

export interface SigningPorts {
  jobs: SigningJobsPort;
  kms: SigningKmsPort;
  mail: SigningMailPort;
  renderer: SigningRendererPort;
  signer: SigningSignerPort;
  storage: SigningStoragePort;
}

export const SIGNING_PORT_NAMES = ["jobs", "kms", "mail", "renderer", "signer", "storage"] as const;

export interface SigningAppOptions {
  /** Browser origins other than the API's own that may send cookie-authenticated requests. */
  allowedOrigins?: string[];
  /** When false (or a function that returns false), `start` is refused with 403. Defaults to true. */
  fileUploadsEnabled?: boolean | (() => boolean);
  ports?: Partial<SigningPorts>;
}
