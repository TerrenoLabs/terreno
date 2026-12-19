import {APIError} from "../../errors";
import type {EvidenceBundle} from "./bundle";
import type {SealedDecision} from "./seal";

export interface RecipientReceipt {
  certificateSha256: string;
  completedAt: string;
  decision: SealedDecision;
  finalSha256: string;
  manifestDigest: string;
  manifestKeyId: string;
  participantId: string;
}

/**
 * What a recipient may keep: their own sealed decision and the completion digests. Raw audit
 * events, network details and other participants' decisions never leave the owner's export.
 */
export const projectRecipientReceipt = (
  bundle: Pick<EvidenceBundle, "decisions" | "manifest">,
  participantId: string
): RecipientReceipt => {
  const decision = bundle.decisions.find((candidate) => candidate.participantId === participantId);
  if (!decision) {
    throw new APIError({status: 404, title: "No decision for this participant"});
  }
  return {
    certificateSha256: bundle.manifest.artifacts.certificate,
    completedAt: bundle.manifest.completedAt,
    decision,
    finalSha256: bundle.manifest.artifacts.final,
    manifestDigest: bundle.manifest.digest,
    manifestKeyId: bundle.manifest.keyId,
    participantId,
  };
};
