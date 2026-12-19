/**
 * Ports the signing plugin drives. The host supplies production adapters; the plugin fails
 * closed at construction when any of them is missing.
 */

export interface SigningPageSize {
  height: number;
  /** SHA-256 (hex) of the review image the renderer stored at `review/<id>/page-<n>.png`. */
  sha256?: string;
  width: number;
}

export interface SigningStoragePort {
  /** Removes an object; retention disposal needs it. Absent keys are not an error. */
  delete?: (key: string) => Promise<void>;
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

export interface SigningRetentionOptions {
  /** Legal hold: true keeps the envelope past the period. */
  isHeld?: (envelopeId: string) => Promise<boolean>;
  periodDays: number;
}

/** What every signer must accept. The version names this exact wording in the evidence. */
export interface SigningDisclosure {
  /** The statement of intent the signer confirms, such as "I intend to sign this document." */
  intent: string;
  /** The electronic-records disclosure the signer accepts. */
  text: string;
  version: string;
}

export const DEFAULT_SIGNING_DISCLOSURE: SigningDisclosure = {
  intent: "I intend to sign this document and I adopt my marks as my signature.",
  text: "I agree to use electronic records and signatures for this document.",
  version: "terreno-2026-12",
};

export interface SigningAppOptions {
  /** Browser origins other than the API's own that may send cookie-authenticated requests. */
  allowedOrigins?: string[];
  /**
   * The disclosure and intent text frozen into every envelope at send and shown on review.
   * Defaults to `DEFAULT_SIGNING_DISCLOSURE`; change `version` whenever the wording changes.
   */
  disclosure?: SigningDisclosure;
  /**
   * Drain mode (host supplied). While it returns true `start` and `send` answer 503 so no new
   * envelope enters flight; guest signing, status and retrieval of existing envelopes keep working.
   */
  drain?: () => boolean;
  /** When false (or a function that returns false), `start` is refused with 403. Defaults to true. */
  fileUploadsEnabled?: boolean | (() => boolean);
  /**
   * Guest attempts (challenge, verify, recover, resend) one IP address may make in ten minutes
   * before 429. Defaults to 30. Raise it when many recipients share an address, such as one
   * office; the per-recipient, per-link and per-code limits are separate and stay as they are.
   */
  maxAttemptsPerIp?: number;
  ports?: Partial<SigningPorts>;
  /** Retention of terminal envelopes. Without it nothing is ever disposed of. */
  retention?: SigningRetentionOptions;
}
