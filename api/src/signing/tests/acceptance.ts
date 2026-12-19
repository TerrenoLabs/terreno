import {DateTime} from "luxon";

import {sealAcceptance} from "../completion/finalize";
import type {SigningSignerPort, SigningStoragePort} from "../contracts";
import {appendAuditEvent, auditHead} from "../evidence/audit";
import {envelopeDigest} from "../evidence/frozen";
import {SigningEnvelope} from "../signingEnvelope";

/**
 * Test-only: gives an envelope built straight in the database what `sign` stores for each
 * participant, a decision sealed at acceptance and its audit event, so `finalize` can be tested
 * on its own. A participant whose marks are incomplete is left without a decision.
 */
export const acceptAll = async (
  envelopeId: string,
  ports: {signer: SigningSignerPort; storage: SigningStoragePort}
): Promise<{digest: string}> => {
  const doc = await SigningEnvelope.findExactlyOne({_id: envelopeId});
  const digest = envelopeDigest(doc);
  for (const participant of doc.participants) {
    const spotIds = doc.spots
      .filter((spot) => spot.participantId === participant.id)
      .map((spot) => spot.id);
    const marks = doc.marks.filter((entry) => spotIds.includes(entry.id));
    if (marks.length !== spotIds.length) {
      continue;
    }
    const signedAt = participant.signedAt ?? DateTime.utc().toJSDate();
    const requestId = `req-${participant.id}`;
    const decision = await sealAcceptance({
      acceptedAt: DateTime.fromJSDate(signedAt).toUTC().toISO() ?? "",
      doc,
      marks,
      participantId: participant.id,
      previousEventDigest: (await auditHead(doc.id)) ?? digest,
      requestId,
      ...ports,
    });
    await SigningEnvelope.collection.updateOne(
      {_id: doc._id, "participants.id": participant.id},
      {
        $set: {
          digest,
          "participants.$.decision": decision,
          "participants.$.requestId": requestId,
          "participants.$.signedAt": signedAt,
        },
      }
    );
    await appendAuditEvent({
      actor: participant.id,
      decisionDigest: decision.digest,
      envelopeId: doc.id,
      participantId: participant.id,
      type: "decision-accepted",
    });
  }
  return {digest};
};
