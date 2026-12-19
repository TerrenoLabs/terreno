/**
 * The signing audit trail: one append-only, hash-chained list of events per envelope. Each event
 * names the digest before it, so removing, reordering or editing one breaks the chain. Events
 * carry who acted, from where and when; never a link, a code or mark bytes.
 */
import type {Request} from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {APIError} from "../../errors";
import {getCurrentLogContext} from "../../requestContext";
import {canonicalJson, sha256Hex} from "./canonical";

export type SigningAuditEventType =
  | "completed"
  | "decision-accepted"
  | "declined"
  | "disclosure-accepted"
  | "envelope-sent"
  | "evidence-downloaded"
  | "expired"
  | "final-downloaded"
  | "intent-accepted"
  | "mail-accepted"
  | "mail-attempted"
  | "mail-failed"
  | "receipt-downloaded"
  | "recipient-verified"
  | "review-served"
  | "voided";

/** Who acted and from where. `ip` is Express's `req.ip`, so it honours the host's trusted proxy. */
export interface SigningAuditContext {
  actor: string;
  ip?: string;
  requestId?: string;
  userAgent?: string;
}

export interface SigningAuditInput extends SigningAuditContext {
  envelopeId: string;
  revision?: number;
  type: SigningAuditEventType;
  /** The mailbox the actor proved control of and how. */
  verified?: {address: string; method: string};
  [detail: string]: unknown;
}

export type SigningAuditRecord = Record<string, unknown> & {
  digest: string;
  previousDigest: string | null;
  seq: number;
  type: string;
};

interface SigningAuditEventDocument extends mongoose.Document<string> {
  _id: string;
  envelopeId: string;
  event: SigningAuditRecord;
  seq: number;
}

const signingAuditEventSchema = new mongoose.Schema<SigningAuditEventDocument>(
  {
    _id: {description: "Envelope id and sequence number; makes each position unique", type: String},
    envelopeId: {description: "The envelope the event belongs to", index: true, type: String},
    event: {
      description: "The chained event: actor, time, network details, type and digests",
      type: mongoose.Schema.Types.Mixed,
    },
    seq: {description: "Position in the envelope's chain, from 1", type: Number},
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

export const SigningAuditEvent =
  (mongoose.models.SigningAuditEvent as mongoose.Model<SigningAuditEventDocument> | undefined) ??
  mongoose.model<SigningAuditEventDocument>("SigningAuditEvent", signingAuditEventSchema);

const MAX_APPEND_ATTEMPTS = 20;
const MAX_USER_AGENT_LENGTH = 512;

/** The acting party's network details, taken from the live request. */
export const auditContextFor = (req: Request, actor: string): SigningAuditContext => ({
  actor,
  ip: req.ip,
  requestId: req.header("x-request-id") ?? getCurrentLogContext()?.requestId,
  userAgent: req.header("user-agent")?.slice(0, MAX_USER_AGENT_LENGTH),
});

export const SYSTEM_AUDIT_CONTEXT: SigningAuditContext = {actor: "system"};

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as {code?: number}).code === 11000;

/** The digest at the head of an envelope's chain, or null when it has no events yet. */
export const auditHead = async (envelopeId: string): Promise<string | null> => {
  const [last] = await SigningAuditEvent.find({envelopeId}).sort({seq: -1}).limit(1);
  return last ? last.event.digest : null;
};

/**
 * Appends one event. The sequence number is part of the document id, so two writers racing for
 * the same position cannot both win; the loser re-reads the head and chains after it.
 */
export const appendAuditEvent = async ({
  envelopeId,
  ...detail
}: SigningAuditInput): Promise<SigningAuditRecord> => {
  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
    const [last] = await SigningAuditEvent.find({envelopeId}).sort({seq: -1}).limit(1);
    const seq = (last?.seq ?? 0) + 1;
    const body = JSON.parse(
      JSON.stringify({
        ...detail,
        at: DateTime.utc().toISO(),
        previousDigest: last ? last.event.digest : null,
        seq,
      })
    ) as Record<string, unknown>;
    const event = {...body, digest: sha256Hex(canonicalJson(body))} as SigningAuditRecord;
    try {
      await SigningAuditEvent.create({_id: `${envelopeId}:${seq}`, envelopeId, event, seq});
      return event;
    } catch (error) {
      if (!isDuplicateKey(error)) {
        throw error;
      }
    }
  }
  throw new APIError({status: 503, title: "Audit trail is busy, try again"});
};

/**
 * Reads an envelope's chain and checks it: consecutive sequence numbers, each event naming the
 * digest before it, and every digest matching its content. Fails closed on any break.
 */
export const loadAuditChain = async (envelopeId: string): Promise<SigningAuditRecord[]> => {
  const stored = await SigningAuditEvent.find({envelopeId}).sort({seq: 1});
  const events = stored.map((entry) => entry.event);
  events.forEach((event, index) => {
    const {digest, ...body} = event;
    const previous = index ? events[index - 1].digest : null;
    const isIntact =
      event.seq === index + 1 &&
      stored[index].seq === event.seq &&
      event.previousDigest === previous &&
      sha256Hex(canonicalJson(body)) === digest;
    if (!isIntact) {
      throw new APIError({
        code: "audit-chain-broken",
        status: 409,
        title: "Signing audit trail was altered",
      });
    }
  });
  return events;
};
