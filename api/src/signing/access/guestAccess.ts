/**
 * Guest recipient authentication for the signing plugin: invitation lookup, code and PKCE
 * checks, scoped short-lived sessions, origin checks for cookies and request throttling.
 * Secrets are only ever stored as digests.
 */
import {createHash, randomBytes, timingSafeEqual} from "node:crypto";
import type {Request} from "express";
import {DateTime} from "luxon";
import {APIError} from "../../errors";
import type {SigningEnvelopeDocument, SigningParticipant} from "../../types/models/signingTypes";
import type {SigningKmsPort} from "../contracts";
import {SigningEnvelope} from "../signingEnvelope";

export const SESSION_COOKIE = "signing_session";
export const SESSION_TTL_MINUTES = 15;
export const CODE_TTL_MINUTES = 10;
export const MAX_CODE_ATTEMPTS = 5;

const THROTTLE_WINDOW_MINUTES = 10;
const MAX_PER_RECIPIENT = 5;
export const DEFAULT_MAX_ATTEMPTS_PER_IP = 30;

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export const hashesMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export const newSecret = (): string => randomBytes(32).toString("base64url");

/** Keyed digest of a code; the key lives in the KMS port, so a database leak cannot test codes. */
export const codeDigest = (
  kms: SigningKmsPort,
  input: {code: string; envelopeId: string; participantId: string}
): Promise<string> => kms.mac(`code:${input.envelopeId}:${input.participantId}:${input.code}`);

/** True when the verifier hashes (S256, base64url) to the challenge registered with the code. */
export const pkceMatches = (verifier: string, challenge: string): boolean =>
  hashesMatch(createHash("sha256").update(verifier).digest("base64url"), challenge);

const readCookie = (req: Request, name: string): string | undefined => {
  const header = req.headers.cookie;
  if (!header) {
    return undefined;
  }
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return undefined;
};

/** Counts attempts per key inside a sliding window; one instance per SigningApp. */
export class AttemptLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxPerIp: number;

  constructor({maxPerIp = DEFAULT_MAX_ATTEMPTS_PER_IP}: {maxPerIp?: number} = {}) {
    if (!Number.isInteger(maxPerIp) || maxPerIp < 1) {
      throw new APIError({
        status: 500,
        title: "SigningApp maxAttemptsPerIp must be a whole number of at least 1",
      });
    }
    this.maxPerIp = maxPerIp;
  }

  /** Records an attempt and throws 429 once the key has used its allowance. */
  consume(key: string, max: number): void {
    const now = DateTime.now().toMillis();
    const windowStart = now - THROTTLE_WINDOW_MINUTES * 60 * 1000;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > windowStart);
    if (recent.length >= max) {
      this.hits.set(key, recent);
      throw new APIError({status: 429, title: "Too many requests. Try again later."});
    }
    recent.push(now);
    this.hits.set(key, recent);
  }

  throttleIp(req: Request): void {
    this.consume(`ip:${req.ip ?? "unknown"}`, this.maxPerIp);
  }

  throttleRecipient(envelopeId: string, participantId: string): void {
    this.consume(`recipient:${envelopeId}:${participantId}`, MAX_PER_RECIPIENT);
  }
}

export interface InvitationMatch {
  doc: SigningEnvelopeDocument;
  participant: SigningParticipant;
  /** True when the link is a pending replacement issued by a recovery request. */
  isRecovery: boolean;
  /** True when the link is the one-time retrieval link to a completed copy. */
  isRetrieval: boolean;
  /** True when the link already passed a code check, so it can only look the recipient up. */
  isRedeemed: boolean;
  /** Digest of the presented link. */
  linkHash: string;
}

/** Finds the open envelope and recipient an invitation (or pending recovery link) belongs to. */
export const findInvitation = async (invitation: string): Promise<InvitationMatch | undefined> => {
  const hash = sha256(invitation);
  const now = DateTime.now().toJSDate();
  const doc = await SigningEnvelope.findOneOrNone({
    $or: [
      {
        // A closed signing window accepts no link, so nothing is mailed or verified after it.
        $or: [{expiresAt: {$exists: false}}, {expiresAt: null}, {expiresAt: {$gt: now}}],
        participants: {$elemMatch: {$or: [{invitationHash: hash}, {recoveryHash: hash}]}},
        status: "sent",
      },
      {
        disposedAt: {$exists: false},
        participants: {$elemMatch: {retrievalExpires: {$gt: now}, retrievalHash: hash}},
        status: "completed",
      },
    ],
  });
  const participant = doc?.participants.find(
    (p) => p.invitationHash === hash || p.recoveryHash === hash || p.retrievalHash === hash
  );
  if (!doc || !participant) {
    return undefined;
  }
  const isRetrieval = participant.retrievalHash === hash;
  const isRecovery = !isRetrieval && participant.invitationHash !== hash;
  return {
    doc,
    isRecovery,
    isRedeemed: !isRecovery && !isRetrieval && Boolean(participant.invitationRedeemedAt),
    isRetrieval,
    linkHash: hash,
    participant,
  };
};

/** Resolves a link that can still start or pass a code check; a redeemed link is one-time. */
export const requireInvitation = async (invitation: string): Promise<InvitationMatch> => {
  const match = await findInvitation(invitation);
  if (!match || match.isRedeemed) {
    throw new APIError({status: 401, title: "Invitation is not valid"});
  }
  return match;
};

/** Adds a session and returns the raw secret, which is never stored. */
export const issueSession = (
  participant: SigningParticipant,
  kind: "bearer" | "cookie"
): {secret: string; expires: Date} => {
  const secret = newSecret();
  const now = DateTime.now();
  const expires = now.plus({minutes: SESSION_TTL_MINUTES}).toJSDate();
  participant.sessions = [
    ...participant.sessions.filter((s) => DateTime.fromJSDate(s.expires) > now),
    {expires, hash: sha256(secret), kind},
  ];
  return {expires, secret};
};

/**
 * Cookies are sent by the browser automatically, so a cookie-authenticated request carrying
 * a cross-origin Origin header is refused unless the host listed that origin.
 */
const assertAllowedOrigin = (req: Request, allowedOrigins: string[]): void => {
  const origin = req.headers.origin;
  if (!origin) {
    return;
  }
  const host = req.get("host");
  const originHost = URL.canParse(origin) ? new URL(origin).host : undefined;
  const isSameOrigin = Boolean(host) && originHost === host;
  if (!isSameOrigin && !allowedOrigins.includes(origin)) {
    throw new APIError({status: 403, title: "Cross-origin request refused"});
  }
};

export interface GuestSession {
  doc: SigningEnvelopeDocument;
  participant: SigningParticipant;
}

const CLOSED_STATUSES = ["voided", "declined", "expired"] as const;

/**
 * Resolves the recipient behind a cookie or bearer credential, or throws 401. A live session on
 * an envelope that was voided, declined or expired gets 409 instead, unless the caller handles
 * closed envelopes itself (a repeated decline is answered with the original outcome).
 */
export const resolveSession = async (
  req: Request,
  allowedOrigins: string[],
  options: {allowClosed?: boolean} = {}
): Promise<GuestSession> => {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const cookie = readCookie(req, SESSION_COOKIE);
  const token = bearer ?? cookie;
  if (!token) {
    throw new APIError({status: 401, title: "Verification required"});
  }
  if (!bearer) {
    assertAllowedOrigin(req, allowedOrigins);
  }
  const hash = sha256(token);
  const kind = bearer ? "bearer" : "cookie";
  const doc = await SigningEnvelope.findOneOrNone({
    participants: {$elemMatch: {"sessions.hash": hash}},
    status: {$in: ["sent", "finalizing", "completed", ...CLOSED_STATUSES]},
  });
  const participant = doc?.participants.find((p) =>
    p.sessions.some(
      (s) => s.hash === hash && s.kind === kind && DateTime.fromJSDate(s.expires) > DateTime.now()
    )
  );
  if (!doc || !participant) {
    throw new APIError({status: 401, title: "Verification required"});
  }
  // The recipient proved who they are, so they are told the request ended rather than asked to
  // verify again for an envelope nobody can sign any more.
  if (!options.allowClosed && (CLOSED_STATUSES as readonly string[]).includes(doc.status)) {
    throw new APIError({code: "closed", status: 409, title: "This request is no longer open"});
  }
  return {doc, participant};
};
