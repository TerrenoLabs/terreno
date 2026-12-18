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
  to: string;
  /** Opaque invitation token for the recipient's link. */
  invitation?: string;
  /** Six-digit verification code. */
  code?: string;
}

export interface SigningMailPort {
  send: (message: SigningMailMessage) => Promise<void>;
}

export interface SigningJobsPort {
  enqueue: (job: {envelopeId: string; kind: string}) => Promise<void>;
}

export interface SigningPorts {
  jobs: SigningJobsPort;
  mail: SigningMailPort;
  renderer: SigningRendererPort;
  signer: SigningSignerPort;
  storage: SigningStoragePort;
}

export const SIGNING_PORT_NAMES = ["jobs", "mail", "renderer", "signer", "storage"] as const;

export interface SigningAppOptions {
  /** When false (or a function that returns false), `start` is refused with 403. Defaults to true. */
  fileUploadsEnabled?: boolean | (() => boolean);
  ports?: Partial<SigningPorts>;
}
