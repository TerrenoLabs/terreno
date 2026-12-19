import type {SigningSignerPort} from "../contracts";
import {canonicalJson, sha256Hex} from "./canonical";

export type SealedFieldType = "signature" | "date" | "initials" | "text";

export interface SealedField {
  appearanceSha256: string;
  markSha256: string;
  spotId: string;
  type: SealedFieldType;
  value: string;
}

export interface Seal {
  /** SHA-256 of the canonical JSON of the object without `digest`, `keyId` and `signature`. */
  digest: string;
  keyId: string;
  /** Base64 signature the signer port produced over the UTF-8 bytes of `digest`. */
  signature: string;
}

export interface DecisionPayload {
  acceptedAt: string;
  /** Version of the disclosure the signer accepted, as frozen at send. */
  disclosureVersion?: string;
  fields: SealedField[];
  frozenDigest: string;
  participantId: string;
  previousEventDigest: string;
  requestId: string;
}

export type SealedDecision = DecisionPayload & Seal;

export interface ManifestPayload {
  artifacts: Record<string, string>;
  completedAt: string;
  decisionDigests: string[];
  eventHead: string;
  frozenDigest: string;
}

export type SealedManifest = ManifestPayload & Seal;

const seal = async <T extends object>(payload: T, signer: SigningSignerPort): Promise<T & Seal> => {
  const digest = sha256Hex(canonicalJson(payload));
  const {keyId, signature} = await signer.sign(digest);
  return {...payload, digest, keyId, signature};
};

export const sealDecision = async ({
  signer,
  ...payload
}: DecisionPayload & {signer: SigningSignerPort}): Promise<SealedDecision> =>
  seal<DecisionPayload>(payload, signer);

export const sealManifest = async ({
  artifacts,
  completedAt,
  decisions,
  eventHead,
  frozenDigest,
  signer,
}: {
  artifacts: Record<string, string>;
  completedAt: string;
  decisions: SealedDecision[];
  eventHead: string;
  frozenDigest: string;
  signer: SigningSignerPort;
}): Promise<SealedManifest> =>
  seal<ManifestPayload>(
    {
      artifacts,
      completedAt,
      decisionDigests: decisions.map((decision) => decision.digest),
      eventHead,
      frozenDigest,
    },
    signer
  );
