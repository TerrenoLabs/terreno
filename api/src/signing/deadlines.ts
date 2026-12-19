import type {DateTime} from "luxon";
import {appendAuditEvent, SYSTEM_AUDIT_CONTEXT} from "./evidence/audit";
import {SigningEnvelope} from "./signingEnvelope";

/** Moves every sent envelope past its deadline to expired; safe to run repeatedly. */
export const expire = async ({now}: {now: DateTime}): Promise<{expired: number}> => {
  const overdue = await SigningEnvelope.find(
    {expiresAt: {$lt: now.toJSDate()}, status: "sent"},
    {_id: 1, revision: 1}
  );
  let expired = 0;
  for (const doc of overdue) {
    // One conditional write per envelope, so expiry racing a final signature has one outcome
    // and only the write that closed the envelope is recorded.
    const closed = await SigningEnvelope.findOneAndUpdate(
      {_id: doc._id, expiresAt: {$lt: now.toJSDate()}, status: "sent"},
      {$set: {status: "expired"}}
    );
    if (closed) {
      expired += 1;
      await appendAuditEvent({
        ...SYSTEM_AUDIT_CONTEXT,
        envelopeId: closed.id,
        revision: closed.revision,
        type: "expired",
      });
    }
  }
  return {expired};
};
