/**
 * Durable mail outbox for the signing plugin. A message is queued on the envelope document in
 * the same write as the state change that caused it, with its secret payload sealed by the KMS
 * port. Delivery is retried with the same delivery id so the provider can deduplicate it, and
 * the ciphertext is erased once the mail is acknowledged, superseded or expired.
 */
import {createHash} from "node:crypto";
import {DateTime} from "luxon";
import {logger} from "../../logger";
import type {
  SigningEnvelopeDocument,
  SigningOutboxEntry,
  SigningOutboxKind,
  SigningParticipant,
} from "../../types/models/signingTypes";
import type {SigningKmsPort, SigningMailPort} from "../contracts";
import {appendAuditEvent, SYSTEM_AUDIT_CONTEXT} from "../evidence/audit";
import {SigningEnvelope} from "../signingEnvelope";

interface OutboxPayload {
  code?: string;
  invitation?: string;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Stable per generation: an id never repeats for a different payload and never leaks one. */
const deliveryIdFor = (input: {
  envelopeId: string;
  generation: number;
  kind: SigningOutboxKind;
  participantId: string;
}): string =>
  sha256Hex(`${input.kind}:${input.envelopeId}:${input.participantId}:${input.generation}`);

/** Marks pending entries as superseded and erases their ciphertext. Caller saves the document. */
const supersedeOutbox = (
  doc: SigningEnvelopeDocument,
  participantId: string,
  kinds: SigningOutboxKind[]
): void => {
  for (const entry of doc.outbox) {
    if (entry.status === "pending" && entry.participantId === participantId) {
      if (kinds.includes(entry.kind)) {
        entry.status = "superseded";
        entry.ciphertext = undefined;
      }
    }
  }
  doc.markModified("outbox");
};

/** Erases every pending message of an envelope, for a void. Caller saves the document. */
export const eraseOutbox = (doc: SigningEnvelopeDocument): void => {
  for (const entry of doc.outbox) {
    if (entry.status === "pending") {
      entry.status = "expired";
      entry.ciphertext = undefined;
    }
  }
  doc.markModified("outbox");
};

/** Queues a sealed message on the document; the caller saves it with the state change. */
export const enqueueMail = async (input: {
  doc: SigningEnvelopeDocument;
  expires?: Date;
  kind: SigningOutboxKind;
  kms: SigningKmsPort;
  participantId: string;
  payload: OutboxPayload;
  supersedes: SigningOutboxKind[];
}): Promise<void> => {
  const {doc, kind, participantId} = input;
  const generation = doc.outbox.filter(
    (entry) => entry.participantId === participantId && entry.kind === kind
  ).length;
  const ciphertext = await input.kms.encrypt(JSON.stringify(input.payload));
  supersedeOutbox(doc, participantId, input.supersedes);
  doc.outbox.push({
    attempts: 0,
    ciphertext,
    created: DateTime.now().toJSDate(),
    deliveryId: deliveryIdFor({envelopeId: doc.id, generation, kind, participantId}),
    expires: input.expires,
    kind,
    participantId,
    status: "pending",
  });
  doc.markModified("outbox");
};

const settle = async (
  doc: SigningEnvelopeDocument,
  entry: SigningOutboxEntry,
  status: "delivered" | "expired" | "superseded"
): Promise<void> => {
  const set: Record<string, unknown> = {"outbox.$[e].status": status};
  if (status === "delivered") {
    set["outbox.$[e].delivered"] = DateTime.now().toJSDate();
  }
  await SigningEnvelope.collection.updateOne(
    {_id: doc._id},
    {$set: set, $unset: {"outbox.$[e].ciphertext": ""}},
    {arrayFilters: [{"e.deliveryId": entry.deliveryId}]}
  );
};

const isOpen = (doc: SigningEnvelopeDocument): boolean =>
  doc.status === "sent" && (!doc.expiresAt || DateTime.fromJSDate(doc.expiresAt) > DateTime.now());

/**
 * Whether an entry may still be delivered. A completed copy is fetched through retrieval mail
 * (and the codes that unlock it), which outlive the signer's own decision; nothing is sent
 * once retention disposed of the envelope.
 */
const canDeliver = (
  doc: SigningEnvelopeDocument,
  entry: SigningOutboxEntry,
  participant: SigningParticipant | undefined
): boolean => {
  if (!participant) {
    return false;
  }
  if (doc.status === "completed") {
    return !doc.disposedAt && (entry.kind === "retrieve" || entry.kind === "code");
  }
  return !participant.signedAt && isOpen(doc);
};

/**
 * Sends every pending message once. Suppresses (and erases) messages whose envelope closed,
 * whose recipient signed, whose link or code was replaced, or that outlived their expiry.
 * Returns how many deliveries failed; those stay pending with the same delivery id.
 */
export const flushOutbox = async (input: {
  envelopeId?: string;
  kms: SigningKmsPort;
  mail: SigningMailPort;
}): Promise<{failed: number; sent: number}> => {
  const docs = await SigningEnvelope.find({
    ...(input.envelopeId ? {_id: input.envelopeId} : {}),
    "outbox.status": "pending" as SigningOutboxEntry["status"],
  });
  let failed = 0;
  let sent = 0;
  for (const doc of docs) {
    for (const entry of doc.outbox.filter((e) => e.status === "pending")) {
      const participant = doc.participants.find((p) => p.id === entry.participantId);
      const isExpired = entry.expires && DateTime.fromJSDate(entry.expires) < DateTime.now();
      if (!participant || !canDeliver(doc, entry, participant) || isExpired) {
        await settle(doc, entry, "expired");
        continue;
      }
      if (!entry.ciphertext) {
        await settle(doc, entry, "superseded");
        continue;
      }
      const mailEvent = {
        ...SYSTEM_AUDIT_CONTEXT,
        deliveryId: entry.deliveryId,
        envelopeId: doc.id,
        mailKind: entry.kind,
        participantId: participant.id,
        revision: doc.revision,
      };
      try {
        const payload = JSON.parse(await input.kms.decrypt(entry.ciphertext)) as OutboxPayload;
        if (entry.kind === "code" && !participant.codeHash) {
          await settle(doc, entry, "superseded");
          continue;
        }
        if (payload.invitation) {
          const hash = sha256Hex(payload.invitation);
          if (
            hash !== participant.invitationHash &&
            hash !== participant.recoveryHash &&
            hash !== participant.retrievalHash
          ) {
            await settle(doc, entry, "superseded");
            continue;
          }
        }
        // The trail records the attempt and the provider's answer. Provider acceptance is not
        // proof of delivery, and the link or code itself is never recorded.
        await appendAuditEvent({...mailEvent, type: "mail-attempted"});
        await input.mail.send({...payload, deliveryId: entry.deliveryId, to: participant.email});
        await settle(doc, entry, "delivered");
        await appendAuditEvent({...mailEvent, type: "mail-accepted"});
        sent += 1;
      } catch (error) {
        failed += 1;
        await appendAuditEvent({...mailEvent, type: "mail-failed"});
        await SigningEnvelope.collection.updateOne(
          {_id: doc._id},
          {$inc: {"outbox.$[e].attempts": 1}},
          {arrayFilters: [{"e.deliveryId": entry.deliveryId}]}
        );
        // A provider error can echo the request, so its message and stack are never logged:
        // only the error class, which cannot carry the invitation or code.
        logger.warn("Signing mail delivery failed", {
          attempts: entry.attempts + 1,
          deliveryId: entry.deliveryId,
          errorName: error instanceof Error ? error.name : typeof error,
          kind: entry.kind,
        });
      }
    }
  }
  return {failed, sent};
};
