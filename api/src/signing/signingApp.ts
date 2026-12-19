/**
 * SigningApp plugin for @terreno/api.
 *
 * Mounts `/signing` actions that carry one PDF from upload through placement, invitation,
 * recipient verification, signing and a sealed receipt. All I/O goes through injected ports
 * (`SigningPorts`); registration throws when a port is missing so a host cannot run unsealed.
 */
import {randomInt} from "node:crypto";
import express, {type Application, type Request, type Response} from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import type {CollectionActionConfig, InstanceActionConfig} from "../actions";
import {asyncHandler, modelRouter, type OpenApiMiddleware} from "../api";
import {APIError, isAPIError} from "../errors";
import {logger} from "../logger";
import {Permissions} from "../permissions";
import type {TerrenoPlugin} from "../terrenoPlugin";
import type {
  SigningEnvelopeDocument,
  SigningEnvelopeStatus,
  SigningParticipant,
  SigningSpot,
} from "../types/models/signingTypes";
import {z} from "../zodOpenApi";
import {
  AttemptLimiter,
  CODE_TTL_MINUTES,
  codeDigest,
  findInvitation,
  type GuestSession,
  hashesMatch,
  issueSession,
  MAX_CODE_ATTEMPTS,
  newSecret,
  pkceMatches,
  requireInvitation,
  resolveSession,
  SESSION_COOKIE,
  SESSION_TTL_MINUTES,
  sha256,
} from "./access/guestAccess";
import {acceptedAppearanceKey, finalize, loadSourceCopies} from "./completion/finalize";
import {
  DEFAULT_SIGNING_DISCLOSURE,
  SIGNING_PORT_NAMES,
  type SigningAppOptions,
  type SigningDisclosure,
  type SigningPorts,
  type SigningRetentionOptions,
} from "./contracts";
import {expire} from "./deadlines";
import {
  bindDecisionEvidence,
  bindDecisionJobs,
  DEFAULT_DEADLINE_DAYS,
  decline,
  review,
  sign,
  voidEnvelope,
} from "./decisions";
import {
  appendAuditEvent,
  auditContextFor,
  loadAuditChain,
  type SigningAuditEventType,
} from "./evidence/audit";
import type {SigningEvidenceExport, StoredEvidence} from "./evidence/bundle";
import {sha256Hex} from "./evidence/canonical";
import {envelopeDigest} from "./evidence/frozen";
import {projectRecipientReceipt} from "./evidence/receipt";
import type {SealedDecision, SealedManifest} from "./evidence/seal";
import {enqueueMail, eraseOutbox, flushOutbox} from "./mail/outbox";
import {SigningEnvelope} from "./signingEnvelope";

const noStore = (res: Response): void => {
  res.setHeader("Cache-Control", "no-store");
};

/**
 * The session cookie is Secure everywhere except local development and tests, which run over
 * plain HTTP. Staging, preview and unset environments are treated as HTTPS deployments.
 */
const INSECURE_COOKIE_ENVIRONMENTS = ["development", "test"];
const isSecureCookieEnvironment = (): boolean =>
  !INSECURE_COOKIE_ENVIRONMENTS.includes(process.env.NODE_ENV ?? "");

/**
 * Saves an envelope a guest or resend request changed. Code attempts bump the document version,
 * so a save from a snapshot older than a guess fails here instead of rewinding the counter.
 */
const saveEnvelope = async (doc: SigningEnvelopeDocument): Promise<void> => {
  try {
    await doc.save();
  } catch (error) {
    if (error instanceof mongoose.Error.VersionError) {
      throw new APIError({status: 409, title: "The envelope changed. Try again."});
    }
    throw error;
  }
};

/** A participant as stored: unset fields are dropped rather than written as null. */
const storedParticipant = (participant: SigningParticipant): Record<string, unknown> =>
  Object.fromEntries(Object.entries(participant).filter(([, value]) => value !== undefined));

const stagingKey = (envelopeId: string): string => `staging/${envelopeId}`;
const frozenKey = (envelopeId: string): string => `frozen/${envelopeId}`;

const staleDraft = (): APIError =>
  new APIError({code: "stale-revision", status: 409, title: "Draft revision is stale"});

const assertPorts = (ports: Partial<SigningPorts> | undefined): SigningPorts => {
  const missing = SIGNING_PORT_NAMES.filter((name) => !ports?.[name]);
  if (missing.length > 0) {
    throw new APIError({
      status: 500,
      title: `SigningApp is missing required adapters: ${missing.join(", ")}`,
    });
  }
  return ports as SigningPorts;
};

const participantSchema = z.object({
  email: z.string().email(),
  id: z.string().min(1),
  name: z.string().min(1),
});
const spotSchema = z.object({
  h: z.number().positive().max(1),
  id: z.string().min(1),
  label: z.string().optional(),
  page: z.number().int().min(0),
  participantId: z.string().min(1),
  type: z.string().min(1),
  w: z.number().positive().max(1),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
const revisionBody = z.object({revision: z.number().int().min(0)}).strict();
const saveDraftBody = z
  .object({
    participants: z.array(participantSchema),
    revision: z.number().int().min(0),
    spots: z.array(spotSchema),
  })
  .strict();
const challengeBody = z
  .object({codeChallenge: z.string().min(43).max(128).optional(), invitation: z.string().min(1)})
  .strict();
const verifyBody = z
  .object({
    code: z.string().min(1),
    codeVerifier: z.string().min(43).max(128).optional(),
    invitation: z.string().min(1),
  })
  .strict();
// Not strict: extra fields such as an address are ignored, never honored.
const recoverBody = z.object({invitation: z.string().min(1)});
const declineBody = z.object({requestId: z.string().min(1)}).strict();
const resendBody = z.object({participantId: z.string().min(1)}).strict();
const signBody = z
  .object({
    acceptedDisclosure: z.literal(true),
    digest: z.string().min(1),
    fields: z.array(
      z.object({
        id: z.string().min(1),
        mark: z.object({
          kind: z.string(),
          png: z.string().optional(),
          text: z.string().optional(),
        }),
      })
    ),
    intent: z.literal(true),
    previewDigest: z.string().min(1),
    requestId: z.string().min(1),
  })
  .strict();
const retrieveBody = z.union([
  z.object({kind: z.enum(["receipt", "final", "evidence"])}).strict(),
  // A zero-based page of the frozen review copy, served to the owner and to a verified recipient.
  z.object({page: z.number().int().min(0)}).strict(),
]);

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** A retrieval link lives one day and works once; a resend replaces it. */
const RETRIEVAL_LINK_HOURS = 24;
const MAX_RESENDS_PER_PARTICIPANT = 5;
const TERMINAL_STATUSES: SigningEnvelopeStatus[] = ["completed", "declined", "voided", "expired"];

const finalKey = (envelopeId: string): string => `final/${envelopeId}/final.pdf`;

/** Every object key the plugin may have written for an envelope. */
const objectKeys = (doc: SigningEnvelopeDocument): string[] => [
  stagingKey(doc.id),
  frozenKey(doc.id),
  `review/${doc.id}/original.pdf`,
  ...doc.pages.map((_page, index) => `review/${doc.id}/page-${index}.png`),
  finalKey(doc.id),
  `final/${doc.id}/manifest.json`,
  `final/${doc.id}/decisions.json`,
  `final/${doc.id}/evidence.json`,
  `final/${doc.id}`,
  ...doc.participants.flatMap((participant) =>
    ((participant.decision as unknown as SealedDecision | undefined)?.fields ?? []).map((field) =>
      acceptedAppearanceKey(doc.id, field.appearanceSha256)
    )
  ),
];

const storedJson = async <T>(
  storage: SigningPorts["storage"],
  key: string
): Promise<T | undefined> => {
  const bytes = await storage.get(key);
  return bytes ? (JSON.parse(bytes.toString("utf8")) as T) : undefined;
};

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const requireNotDisposed = (doc: SigningEnvelopeDocument): void => {
  if (doc.disposedAt) {
    throw new APIError({status: 404, title: "Envelope not found"});
  }
};

const requireOwner = (doc: SigningEnvelopeDocument, userId: string | undefined): void => {
  if (!userId || doc.ownerId !== userId) {
    throw new APIError({status: 404, title: "Envelope not found"});
  }
};

const SPOT_TYPES = ["signature", "initials", "date", "text"] as const;
const GEOMETRY_EPSILON = 1e-9;

const invalidDraft = (title: string): APIError => new APIError({status: 422, title});

interface DraftParticipantInput {
  email: string;
  id: string;
}

// Semantic checks the sender can fix; shape errors are already rejected by Zod as 400.
const assertValidLayout = ({
  pageCount,
  participants,
  spots,
}: {
  pageCount: number;
  participants: DraftParticipantInput[];
  spots: SigningSpot[];
}): void => {
  const ids = new Set(participants.map((p) => p.id));
  if (ids.size !== participants.length) {
    throw invalidDraft("Participant ids must be unique");
  }
  const emails = new Set(participants.map((p) => p.email.trim().toLowerCase()));
  if (emails.size !== participants.length) {
    throw invalidDraft("Participant emails must be unique");
  }
  if (new Set(spots.map((spot) => spot.id)).size !== spots.length) {
    throw invalidDraft("Spot ids must be unique");
  }
  for (const spot of spots) {
    if (!(SPOT_TYPES as readonly string[]).includes(spot.type)) {
      throw invalidDraft(`Unknown field type: ${spot.type}`);
    }
    if (!ids.has(spot.participantId)) {
      throw invalidDraft("Spots must reference listed participants");
    }
    if (spot.page >= Math.max(pageCount, 1)) {
      throw invalidDraft("Spot is on a page that does not exist");
    }
    if (spot.x + spot.w > 1 + GEOMETRY_EPSILON || spot.y + spot.h > 1 + GEOMETRY_EPSILON) {
      throw invalidDraft("Spot extends beyond the page");
    }
  }
  for (const [index, a] of spots.entries()) {
    for (const b of spots.slice(index + 1)) {
      const isOverlapping =
        a.page === b.page &&
        a.x < b.x + b.w - GEOMETRY_EPSILON &&
        b.x < a.x + a.w - GEOMETRY_EPSILON &&
        a.y < b.y + b.h - GEOMETRY_EPSILON &&
        b.y < a.y + a.h - GEOMETRY_EPSILON;
      if (isOverlapping) {
        throw invalidDraft("Spots must not overlap");
      }
    }
  }
};

const assertSendable = (doc: SigningEnvelopeDocument): void => {
  if (doc.pages.length === 0) {
    throw invalidDraft("Prepare a document before sending");
  }
  if (doc.participants.length === 0 || doc.spots.length === 0) {
    throw invalidDraft("Add participants and spots before sending");
  }
  const everyoneSigns = doc.participants.every((p) =>
    doc.spots.some((s) => s.participantId === p.id && s.type === "signature")
  );
  if (!everyoneSigns) {
    throw invalidDraft("Every participant needs a signature spot");
  }
};

const requireDraft = (doc: SigningEnvelopeDocument, revision: number): void => {
  if (doc.status !== "draft") {
    throw new APIError({status: 409, title: "Envelope is no longer a draft"});
  }
  if (doc.revision !== revision) {
    throw new APIError({code: "stale-revision", status: 409, title: "Draft revision is stale"});
  }
};

export class SigningApp implements TerrenoPlugin {
  private readonly ports: SigningPorts;
  private readonly allowedOrigins: string[];
  private readonly fileUploadsEnabled: boolean | (() => boolean);
  private readonly limiter: AttemptLimiter;
  private readonly retention?: SigningRetentionOptions;
  private readonly drain?: () => boolean;
  private readonly disclosure: SigningDisclosure;

  constructor(options: SigningAppOptions) {
    this.ports = assertPorts(options.ports);
    this.retention = options.retention;
    this.drain = options.drain;
    this.limiter = new AttemptLimiter({maxPerIp: options.maxAttemptsPerIp});
    if (this.retention && !this.ports.storage.delete) {
      throw new APIError({
        status: 500,
        title: "SigningApp retention needs a storage adapter that can delete objects",
      });
    }
    bindDecisionJobs(this.ports.jobs);
    bindDecisionEvidence({signer: this.ports.signer, storage: this.ports.storage});
    this.disclosure = options.disclosure ?? DEFAULT_SIGNING_DISCLOSURE;
    const hasDisclosure = [
      this.disclosure.intent,
      this.disclosure.text,
      this.disclosure.version,
    ].every((value) => typeof value === "string" && value.trim().length > 0);
    if (!hasDisclosure) {
      throw new APIError({
        status: 500,
        title: "SigningApp disclosure needs a version, text and intent",
      });
    }
    this.allowedOrigins = options.allowedOrigins ?? [];
    this.fileUploadsEnabled = options.fileUploadsEnabled ?? true;
  }

  /**
   * Delivers every queued message (all envelopes, or one). Hosts call it from a job or timer to
   * retry mail left pending by a crash or a provider outage; a retry reuses the delivery id.
   */
  deliverPending(envelopeId?: string): Promise<{failed: number; sent: number}> {
    return flushOutbox({envelopeId, kms: this.ports.kms, mail: this.ports.mail});
  }

  /** Closes every sent envelope whose deadline has passed. Hosts call it from a timer or job. */
  expireOverdue(input: {now?: DateTime} = {}): Promise<{expired: number}> {
    return expire({now: input.now ?? DateTime.utc()});
  }

  /** Chains one audit event for a live request. */
  private async audit(
    req: Request,
    doc: SigningEnvelopeDocument,
    type: SigningAuditEventType,
    detail: {actor: string; participantId?: string; verified?: {address: string; method: string}}
  ): Promise<void> {
    await appendAuditEvent({
      ...auditContextFor(req, detail.actor),
      ...detail,
      envelopeId: doc.id,
      revision: doc.revision,
      type,
    });
  }

  /** The audit identity of a verified recipient. */
  private guestAudit(participant: SigningParticipant): {
    actor: string;
    participantId: string;
    verified: {address: string; method: string};
  } {
    return {
      actor: participant.id,
      participantId: participant.id,
      verified: {address: participant.email, method: "email-code"},
    };
  }

  /**
   * The owner's evidence export: every artifact the manifest seals, with binaries base64-encoded.
   * `verifyExport` checks it offline against pinned public keys.
   */
  private async evidenceExport(
    doc: SigningEnvelopeDocument,
    finalPdf: Buffer
  ): Promise<SigningEvidenceExport> {
    const {storage} = this.ports;
    const manifest = await storedJson<SealedManifest>(storage, `final/${doc.id}/manifest.json`);
    const evidence = await storedJson<StoredEvidence>(storage, `final/${doc.id}/evidence.json`);
    const source = await loadSourceCopies(storage, doc.id);
    if (!manifest || !evidence || !source) {
      throw new APIError({status: 404, title: "Evidence not found"});
    }
    const decisions =
      (await storedJson<SealedDecision[]>(storage, `final/${doc.id}/decisions.json`)) ?? [];
    // Checked against the sealed manifest and the live trail on every export: a stored value
    // that no longer matches what was sealed is refused, never exported.
    const chain = await loadAuditChain(doc.id);
    const head = evidence.events[evidence.events.length - 1];
    const isIntact =
      sha256Hex(evidence.frozenCanonical) === manifest.frozenDigest &&
      doc.digest === manifest.frozenDigest &&
      envelopeDigest(doc) === manifest.frozenDigest &&
      head?.digest === manifest.eventHead &&
      evidence.events.every((event, index) => chain[index]?.digest === event.digest) &&
      decisions.length === manifest.decisionDigests.length &&
      decisions.every((decision, index) => decision.digest === manifest.decisionDigests[index]);
    if (!isIntact) {
      throw new APIError({
        code: "acceptance-altered",
        status: 409,
        title: "Stored evidence no longer matches what was sealed",
      });
    }
    const reviewPages: string[] = [];
    for (const index of evidence.finalPages.keys()) {
      const page = await storage.get(`review/${doc.id}/page-${index}.png`);
      if (!page) {
        throw new APIError({status: 404, title: "Evidence not found"});
      }
      reviewPages.push(page.toString("base64"));
    }
    return {
      // Downloads and other events after the sealed head; not part of what the manifest seals.
      accessEvents: chain.slice(evidence.events.length),
      certificate: evidence.certificate,
      decisions,
      envelopeId: doc.id,
      events: evidence.events,
      final: finalPdf.toString("base64"),
      finalPages: evidence.finalPages,
      frozenCanonical: evidence.frozenCanonical,
      manifest,
      marks: evidence.marks,
      original: source.original.toString("base64"),
      receipt: this.receiptFor(doc),
      review: source.review.toString("base64"),
      reviewPages,
    };
  }

  /** A recipient's own sealed decision and the completion digests; nothing about other parties. */
  private async recipientReceipt(
    doc: SigningEnvelopeDocument,
    participantId: string
  ): Promise<Record<string, unknown>> {
    const {storage} = this.ports;
    const manifest = await storedJson<SealedManifest>(storage, `final/${doc.id}/manifest.json`);
    const decisions = await storedJson<SealedDecision[]>(storage, `final/${doc.id}/decisions.json`);
    if (!manifest || !decisions) {
      throw new APIError({status: 404, title: "Receipt not found"});
    }
    return {...projectRecipientReceipt({decisions, manifest}, participantId)};
  }

  /** Delivery after the state change committed; the queued mail survives a failure here. */
  private async deliverQuietly(envelopeId: string): Promise<void> {
    try {
      await this.deliverPending(envelopeId);
    } catch (error) {
      logger.warn("Signing mail flush failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private assertNotDraining(): void {
    if (this.drain?.()) {
      throw new APIError({
        status: 503,
        title: "Signing is draining and not accepting new envelopes",
      });
    }
  }

  private isUploadEnabled(): boolean {
    return typeof this.fileUploadsEnabled === "function"
      ? this.fileUploadsEnabled()
      : this.fileUploadsEnabled;
  }

  /**
   * Resolves the guest session. A tab that names the envelope and recipient it verified as must
   * match the session claims, so a cookie replaced by another recipient's verification in the
   * same browser is rejected and forces re-verification rather than acting as the other person.
   */
  private async sessionFor(
    req: Request,
    options: {allowClosed?: boolean} = {}
  ): Promise<GuestSession> {
    const session = await resolveSession(req, this.allowedOrigins, options);
    const envelope = req.header("x-signing-envelope");
    const participant = req.header("x-signing-participant");
    const isEnvelopeStale = envelope !== undefined && envelope !== session.doc.id;
    const isParticipantStale = participant !== undefined && participant !== session.participant.id;
    if (isEnvelopeStale || isParticipantStale) {
      throw new APIError({status: 401, title: "Verification required"});
    }
    return session;
  }

  /**
   * Lets a verified recipient read the frozen pages of the one envelope their session is for.
   * Every refusal is the same 404 an unknown envelope gets, so the route never confirms that an
   * envelope exists to a caller with no session, another envelope's session or a replaced cookie.
   */
  private async requirePageSession(req: Request, doc: SigningEnvelopeDocument): Promise<void> {
    const notFound = new APIError({status: 404, title: "Envelope not found"});
    let session: GuestSession;
    try {
      session = await this.sessionFor(req);
    } catch (error) {
      if (isAPIError(error) && error.status < 500) {
        throw notFound;
      }
      throw error;
    }
    if (session.doc.id !== doc.id) {
      throw notFound;
    }
  }

  /**
   * Seals an envelope once every participant has signed: stamps and stores the final copy,
   * then mails each participant a one-time retrieval link. Safe to call again after a crash.
   */
  private async complete(doc: SigningEnvelopeDocument): Promise<void> {
    if (!doc.signature) {
      doc.digest ??= envelopeDigest(doc);
      doc.signature = await this.ports.signer.sign(doc.digest);
      doc.markModified("signature");
      await saveEnvelope(doc);
    }
    await finalize(doc.id, this.ports);
    await this.queueRetrieval(doc.id);
  }

  private receiptFor(doc: SigningEnvelopeDocument): Record<string, unknown> {
    return {
      digest: doc.digest,
      envelopeId: doc.id,
      participants: doc.participants.map((p) => ({
        email: p.email,
        name: p.name,
        signedAt: p.signedAt ? DateTime.fromJSDate(p.signedAt).toISO() : null,
      })),
      signature: doc.signature,
    };
  }

  /** Queues one retrieval link per participant that has none yet, in a single write. */
  private async queueRetrieval(envelopeId: string): Promise<void> {
    const doc = await SigningEnvelope.findExactlyOne({_id: envelopeId});
    if (doc.status !== "completed") {
      return;
    }
    const pending = doc.participants.filter(
      (p) => !doc.outbox.some((e) => e.kind === "retrieve" && e.participantId === p.id)
    );
    if (pending.length > 0 || !doc.completedAt) {
      doc.completedAt ??= DateTime.now().toJSDate();
      for (const participant of pending) {
        await this.issueRetrieval(doc, participant, {revokeSessions: false});
      }
      doc.markModified("participants");
      await saveEnvelope(doc);
    }
    await this.deliverQuietly(doc.id);
  }

  /**
   * Replaces the participant's retrieval link and queues it; the caller saves the document. An
   * owner resend also ends the participant's sessions. Completion does not: the recipient who
   * just signed keeps the session they hold, so they can download the copy they are offered.
   */
  private async issueRetrieval(
    doc: SigningEnvelopeDocument,
    participant: SigningParticipant,
    {revokeSessions}: {revokeSessions: boolean}
  ): Promise<void> {
    const invitation = newSecret();
    participant.retrievalHash = sha256(invitation);
    participant.retrievalExpires = DateTime.now().plus({hours: RETRIEVAL_LINK_HOURS}).toJSDate();
    participant.codeHash = undefined;
    participant.codeLinkHash = undefined;
    participant.codeChallenge = undefined;
    if (revokeSessions) {
      participant.sessions = [];
    }
    await enqueueMail({
      doc,
      kind: "retrieve",
      kms: this.ports.kms,
      participantId: participant.id,
      payload: {invitation},
      supersedes: ["retrieve", "code"],
    });
  }

  /**
   * Deletes the objects of every envelope past the retention period and keeps a record with no
   * content. Envelopes under legal hold stay. Hosts call it from a timer or job.
   */
  async disposeExpired(input: {now?: DateTime} = {}): Promise<{disposed: number; held: number}> {
    const retention = this.retention;
    const remove = this.ports.storage.delete;
    if (!retention || !remove) {
      return {disposed: 0, held: 0};
    }
    const now = input.now ?? DateTime.now();
    const docs = await SigningEnvelope.find({
      disposedAt: {$exists: false},
      status: {$in: TERMINAL_STATUSES},
    });
    let disposed = 0;
    let held = 0;
    for (const doc of docs) {
      const start = DateTime.fromJSDate(doc.completedAt ?? doc.updated);
      if (start.plus({days: retention.periodDays}) > now) {
        continue;
      }
      if (await retention.isHeld?.(doc.id)) {
        held += 1;
        continue;
      }
      for (const key of objectKeys(doc)) {
        await remove.call(this.ports.storage, key);
      }
      doc.disposedAt = now.toJSDate();
      doc.marks = [];
      doc.outbox = [];
      doc.participants = doc.participants.map((p) => ({
        email: "",
        id: p.id,
        name: "",
        sessions: [],
      }));
      doc.markModified("marks");
      doc.markModified("outbox");
      doc.markModified("participants");
      await saveEnvelope(doc);
      disposed += 1;
    }
    return {disposed, held};
  }

  register(app: Application, openApi?: unknown): void {
    const guest = {allowAnonymous: true, permissions: [Permissions.IsAny]};
    const sender = {permissions: [Permissions.IsAuthenticated]};

    const collectionActions: Record<string, CollectionActionConfig<unknown, unknown, unknown>> = {
      challenge: {
        ...guest,
        body: challengeBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const input = body as z.infer<typeof challengeBody>;
          this.limiter.throttleIp(req);
          const {doc, linkHash, participant} = await requireInvitation(input.invitation);
          this.limiter.throttleRecipient(doc.id, participant.id);
          const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
          participant.codeHash = await codeDigest(this.ports.kms, {
            code,
            envelopeId: doc.id,
            participantId: participant.id,
          });
          participant.codeLinkHash = linkHash;
          participant.codeChallenge = input.codeChallenge;
          participant.codeExpires = DateTime.now().plus({minutes: CODE_TTL_MINUTES}).toJSDate();
          participant.codeAttempts = 0;
          doc.markModified("participants");
          await enqueueMail({
            doc,
            expires: participant.codeExpires,
            kind: "code",
            kms: this.ports.kms,
            participantId: participant.id,
            payload: {code},
            supersedes: ["code"],
          });
          await saveEnvelope(doc);
          // Unlike recover, the caller already proved the link, so a provider failure is shown.
          const {failed} = await this.deliverPending(doc.id);
          if (failed > 0) {
            throw new APIError({status: 502, title: "The code could not be sent. Try again."});
          }
          return {sent: true};
        },
        method: "POST",
      },
      decline: {
        ...guest,
        body: declineBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const input = body as z.infer<typeof declineBody>;
          const {doc, participant} = await this.sessionFor(req, {allowClosed: true});
          const result = await decline({
            envelopeId: doc.id,
            participantId: participant.id,
            requestId: input.requestId,
          });
          const hasEvent = (await loadAuditChain(doc.id)).some((e) => e.type === "declined");
          if (!hasEvent) {
            await this.audit(req, doc, "declined", this.guestAudit(participant));
          }
          return result;
        },
        method: "POST",
      },
      mine: {
        ...sender,
        handler: async ({user}) => {
          const docs = await SigningEnvelope.find({ownerId: user?.id})
            .sort({created: -1})
            .limit(50);
          return docs.map((doc) => ({
            id: doc.id,
            pageCount: doc.pages.length,
            participantCount: doc.participants.length,
            revision: doc.revision,
            status: doc.status,
          }));
        },
        method: "GET",
      },
      recover: {
        ...guest,
        body: recoverBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const {invitation} = body as z.infer<typeof recoverBody>;
          this.limiter.throttleIp(req);
          this.limiter.consume(`recover:${sha256(invitation)}`, 3);
          const match = await findInvitation(invitation);
          // The answer is identical whether or not the link matched, so it reveals nothing.
          if (match && !match.isRecovery && !match.participant.signedAt) {
            const {doc, participant} = match;
            const fresh = newSecret();
            participant.recoveryHash = sha256(fresh);
            doc.markModified("participants");
            await enqueueMail({
              doc,
              kind: "recover",
              kms: this.ports.kms,
              participantId: participant.id,
              payload: {invitation: fresh},
              supersedes: ["recover"],
            });
            try {
              await doc.save();
            } catch (error) {
              // Lost a race with another write: answer as always, so a match stays invisible.
              if (!(error instanceof mongoose.Error.VersionError)) {
                throw error;
              }
              return {accepted: true};
            }
            // Never surfaced: a delivery error here would tell the caller the link matched.
            await this.deliverQuietly(doc.id);
          }
          return {accepted: true};
        },
        method: "POST",
      },
      review: {
        ...guest,
        handler: async ({req, res}) => {
          noStore(res);
          const {doc, participant} = await this.sessionFor(req);
          const served = await review({envelopeId: doc.id, participantId: participant.id});
          // Serving the pages is recorded as such; it is not evidence that they were read.
          await this.audit(req, doc, "review-served", this.guestAudit(participant));
          return served;
        },
        method: "POST",
      },
      sign: {
        ...guest,
        body: signBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const input = body as z.infer<typeof signBody>;
          const {doc, participant} = await this.sessionFor(req);
          await sign({
            ...input,
            audit: auditContextFor(req, participant.id),
            envelopeId: doc.id,
            participantId: participant.id,
          });
          const latest = await SigningEnvelope.findExactlyOne({_id: doc._id});
          if (latest.status === "finalizing") {
            await this.complete(latest);
            return {status: "completed"};
          }
          return {status: latest.status};
        },
        method: "POST",
      },
      start: {
        ...sender,
        handler: async ({user}) => {
          this.assertNotDraining();
          if (!this.isUploadEnabled()) {
            throw new APIError({status: 403, title: "File uploads are disabled"});
          }
          const doc = await SigningEnvelope.create({ownerId: user?.id});
          return {id: doc.id, upload: {key: stagingKey(doc.id)}};
        },
        method: "POST",
      },
      verify: {
        ...guest,
        body: verifyBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const input = body as z.infer<typeof verifyBody>;
          this.limiter.throttleIp(req);
          const {doc, isRecovery, isRetrieval, linkHash, participant} = await requireInvitation(
            input.invitation
          );
          const isExpired =
            !participant.codeExpires ||
            DateTime.fromJSDate(participant.codeExpires) < DateTime.now();
          // A code redeems only the link it was requested through, so a recovery link needs its own.
          const isForThisLink = participant.codeLinkHash === linkHash;
          const issuedHash = participant.codeHash;
          if (!issuedHash || isExpired || !isForThisLink) {
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          // Reserve the attempt atomically before comparing, so parallel guesses cannot exceed the
          // cap; the filter also pins the code issued, so a newer challenge cannot be burned.
          const reserved = await SigningEnvelope.collection.updateOne(
            {
              _id: doc._id,
              participants: {
                $elemMatch: {
                  $or: [{codeAttempts: {$lt: MAX_CODE_ATTEMPTS}}, {codeAttempts: {$exists: false}}],
                  codeHash: issuedHash,
                  id: participant.id,
                },
              },
            },
            // The version bump makes a save from an older snapshot fail rather than rewind the count.
            {$inc: {__v: 1, "participants.$.codeAttempts": 1}}
          );
          if (reserved.modifiedCount !== 1) {
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          const isCodeRight = hashesMatch(
            await codeDigest(this.ports.kms, {
              code: input.code,
              envelopeId: doc.id,
              participantId: participant.id,
            }),
            issuedHash
          );
          const challenge = participant.codeChallenge;
          const isVerifierRight = challenge
            ? Boolean(input.codeVerifier) && pkceMatches(input.codeVerifier as string, challenge)
            : !input.codeVerifier;
          if (!isCodeRight || !isVerifierRight) {
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          // A redeemed recovery link replaces the old link and cuts off every earlier session.
          if (isRecovery) {
            participant.invitationHash = participant.recoveryHash;
            participant.sessions = [];
          }
          // The link is one-time: from here it only identifies the recipient to recover.
          if (isRetrieval) {
            participant.retrievalHash = undefined;
            participant.retrievalExpires = undefined;
          } else {
            participant.invitationRedeemedAt = DateTime.now().toJSDate();
            participant.recoveryHash = undefined;
          }
          participant.codeHash = undefined;
          participant.codeLinkHash = undefined;
          participant.codeChallenge = undefined;
          participant.codeAttempts = 0;
          const kind = challenge ? "bearer" : "cookie";
          const {expires, secret} = issueSession(participant, kind);
          // One write redeems the code, stores the session and retires queued code and recovery
          // mail. It matches only while the code is still unredeemed, so of several correct
          // verifies racing exactly one wins, and no stale snapshot is saved over newer state.
          const redeemed = await SigningEnvelope.collection.updateOne(
            {_id: doc._id, participants: {$elemMatch: {codeHash: issuedHash, id: participant.id}}},
            {
              $inc: {__v: 1},
              $set: {
                "outbox.$[mail].status": "superseded",
                "participants.$[recipient]": storedParticipant(participant),
              },
              $unset: {"outbox.$[mail].ciphertext": ""},
            },
            {
              arrayFilters: [
                {"recipient.id": participant.id},
                {
                  "mail.kind": {$in: ["code", "recover"]},
                  "mail.participantId": participant.id,
                  "mail.status": "pending",
                },
              ],
            }
          );
          if (redeemed.modifiedCount !== 1) {
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          await this.audit(req, doc, "recipient-verified", this.guestAudit(participant));
          const identity = {envelopeId: doc.id, participantId: participant.id};
          if (kind === "bearer") {
            return {...identity, bearer: secret, expiresAt: DateTime.fromJSDate(expires).toISO()};
          }
          res.cookie(SESSION_COOKIE, secret, {
            httpOnly: true,
            maxAge: SESSION_TTL_MINUTES * 60 * 1000,
            path: "/signing",
            sameSite: "strict",
            secure: isSecureCookieEnvironment(),
          });
          return identity;
        },
        method: "POST",
      },
    };

    const instanceActions: Record<
      string,
      InstanceActionConfig<SigningEnvelopeDocument, unknown, unknown, unknown>
    > = {
      draft: {
        ...sender,
        handler: async ({doc, user}) => {
          requireOwner(doc, user?.id);
          return {
            pages: doc.pages,
            participants: plain(doc.participants).map(({email, id, name}) => ({email, id, name})),
            revision: doc.revision,
            spots: plain(doc.spots),
            status: doc.status,
          };
        },
        method: "GET",
      },
      prepare: {
        ...sender,
        body: revisionBody,
        handler: async ({body, doc, user}) => {
          requireOwner(doc, user?.id);
          requireDraft(doc, (body as z.infer<typeof revisionBody>).revision);
          const bytes = await this.ports.storage.get(stagingKey(doc.id));
          if (!bytes) {
            throw new APIError({status: 400, title: "No upload has been staged"});
          }
          const {pages} = await this.ports.renderer.prepare({bytes, envelopeId: doc.id});
          const updated = await SigningEnvelope.findOneAndUpdate(
            {_id: doc._id, revision: doc.revision, status: "draft"},
            {$inc: {revision: 1}, $set: {pages, sourceDigest: sha256(bytes.toString("base64"))}},
            {new: true}
          );
          if (!updated) {
            throw staleDraft();
          }
          return {pages: updated.pages, revision: updated.revision};
        },
        method: "POST",
      },
      resend: {
        ...sender,
        body: resendBody,
        handler: async ({body, doc, req, user}) => {
          requireOwner(doc, user?.id);
          requireNotDisposed(doc);
          const {participantId} = body as z.infer<typeof resendBody>;
          const participant = doc.participants.find((p) => p.id === participantId);
          if (!participant) {
            throw new APIError({status: 404, title: "Participant not found"});
          }
          if (doc.status === "completed") {
            // A completed copy goes only to the address frozen at send, behind a fresh link.
            this.limiter.throttleIp(req);
            this.limiter.consume(`resend:${doc.id}:${participant.id}`, MAX_RESENDS_PER_PARTICIPANT);
            await this.issueRetrieval(doc, participant, {revokeSessions: true});
            doc.markModified("participants");
            await saveEnvelope(doc);
            await this.deliverQuietly(doc.id);
            return {status: doc.status};
          }
          if (doc.status !== "sent" || participant.signedAt) {
            throw new APIError({status: 409, title: "Participant cannot be re-invited"});
          }
          // The mailbox is the one frozen at send time; the owner cannot redirect it.
          const invitation = newSecret();
          participant.invitationHash = sha256(invitation);
          participant.invitationRedeemedAt = undefined;
          participant.recoveryHash = undefined;
          participant.codeHash = undefined;
          participant.codeLinkHash = undefined;
          participant.codeChallenge = undefined;
          participant.sessions = [];
          doc.markModified("participants");
          await enqueueMail({
            doc,
            kind: "invite",
            kms: this.ports.kms,
            participantId: participant.id,
            payload: {invitation},
            supersedes: ["invite", "recover", "code"],
          });
          await saveEnvelope(doc);
          await this.deliverQuietly(doc.id);
          return {status: doc.status};
        },
        method: "POST",
      },
      retrieve: {
        allowAnonymous: true,
        body: retrieveBody,
        handler: async ({body, doc, req, res, user}) => {
          requireNotDisposed(doc);
          const input = body as z.infer<typeof retrieveBody>;
          if ("page" in input) {
            if (user) {
              requireOwner(doc, user.id);
            } else {
              await this.requirePageSession(req, doc);
            }
            // Checked before storage is touched, so a page number never forms an unknown key.
            if (input.page >= doc.pages.length) {
              throw new APIError({status: 404, title: "Page not found"});
            }
            const png = await this.ports.storage.get(`review/${doc.id}/page-${input.page}.png`);
            if (!png) {
              throw new APIError({status: 404, title: "Page not found"});
            }
            noStore(res);
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.status(200).type("image/png").send(png);
            return;
          }
          const {kind} = input;
          let guestParticipantId: string | undefined;
          if (user) {
            requireOwner(doc, user.id);
          } else {
            // A guest holds a session scoped to one envelope and may fetch its final copy and
            // their own receipt, never the owner's evidence.
            const session = await this.sessionFor(req);
            if (session.doc.id !== doc.id || kind === "evidence") {
              throw new APIError({status: 404, title: "Envelope not found"});
            }
            guestParticipantId = session.participant.id;
          }
          if (doc.status !== "completed") {
            throw new APIError({status: 409, title: "Envelope is not complete"});
          }
          noStore(res);
          res.setHeader("X-Content-Type-Options", "nosniff");
          const downloader = guestParticipantId
            ? this.guestAudit(
                doc.participants.find((p) => p.id === guestParticipantId) as SigningParticipant
              )
            : {actor: `sender:${user?.id}`};
          if (kind === "final" || kind === "evidence") {
            const finalPdf = await this.ports.storage.get(finalKey(doc.id));
            if (!finalPdf) {
              throw new APIError({status: 404, title: "Final copy not found"});
            }
            if (kind === "final") {
              await this.audit(req, doc, "final-downloaded", downloader);
              res
                .status(200)
                .type("application/pdf")
                .setHeader("Content-Disposition", 'attachment; filename="signed.pdf"');
              res.send(finalPdf);
              return;
            }
            const exported = await this.evidenceExport(doc, finalPdf);
            await this.audit(req, doc, "evidence-downloaded", downloader);
            res
              .status(200)
              .type("application/json")
              .setHeader("Content-Disposition", 'attachment; filename="evidence.json"');
            res.send(Buffer.from(JSON.stringify(exported)));
            return;
          }
          const receipt = guestParticipantId
            ? await this.recipientReceipt(doc, guestParticipantId)
            : this.receiptFor(doc);
          await this.audit(req, doc, "receipt-downloaded", downloader);
          // Served as a download so no intermediary caches or renders it inline.
          res
            .status(200)
            .type("application/octet-stream")
            .send(Buffer.from(JSON.stringify(receipt)));
        },
        method: "POST",
        permissions: [Permissions.IsAny],
      },
      saveDraft: {
        ...sender,
        body: saveDraftBody,
        handler: async ({body, doc, user}) => {
          requireOwner(doc, user?.id);
          const input = body as z.infer<typeof saveDraftBody>;
          requireDraft(doc, input.revision);
          const spots = input.spots as SigningSpot[];
          assertValidLayout({pageCount: doc.pages.length, participants: input.participants, spots});
          const participants: SigningParticipant[] = input.participants.map((p) => ({
            email: p.email.trim().toLowerCase(),
            id: p.id,
            name: p.name,
            sessions: [],
          }));
          const updated = await SigningEnvelope.findOneAndUpdate(
            {_id: doc._id, revision: doc.revision, status: "draft"},
            {$inc: {revision: 1}, $set: {participants, spots}},
            {new: true}
          );
          if (!updated) {
            throw staleDraft();
          }
          return {revision: updated.revision};
        },
        method: "POST",
      },
      send: {
        ...sender,
        body: revisionBody,
        handler: async ({body, doc, req, user}) => {
          this.assertNotDraining();
          requireOwner(doc, user?.id);
          requireDraft(doc, (body as z.infer<typeof revisionBody>).revision);
          assertSendable(doc);
          assertValidLayout({
            pageCount: doc.pages.length,
            participants: doc.participants,
            spots: doc.spots,
          });
          const staged = await this.ports.storage.get(stagingKey(doc.id));
          if (!staged || sha256(staged.toString("base64")) !== doc.sourceDigest) {
            throw new APIError({
              status: 409,
              title: "The staged upload changed since it was prepared",
            });
          }
          // Sent bytes live under their own key so replacing the staged upload cannot alter them.
          await this.ports.storage.put(frozenKey(doc.id), Buffer.from(staged));
          for (const participant of doc.participants) {
            const invitation = newSecret();
            participant.invitationHash = sha256(invitation);
            await enqueueMail({
              doc,
              kind: "invite",
              kms: this.ports.kms,
              participantId: participant.id,
              payload: {invitation},
              supersedes: [],
            });
          }
          // The status guard makes concurrent sends race to one winner; the invitations are
          // queued in the same write, so a crash after it cannot lose them.
          const sent = await SigningEnvelope.findOneAndUpdate(
            {_id: doc._id, revision: doc.revision, status: "draft"},
            {
              $inc: {revision: 1},
              $set: {
                // Frozen with the pages: what every signer is shown and binds by digest.
                disclosure: {...this.disclosure},
                expiresAt: DateTime.utc().plus({days: DEFAULT_DEADLINE_DAYS}).toJSDate(),
                frozenKey: frozenKey(doc.id),
                originalSha256: sha256Hex(staged),
                outbox: plain(doc.outbox),
                participants: plain(doc.participants),
                status: "sent",
              },
            },
            {new: true}
          );
          if (!sent) {
            throw new APIError({status: 409, title: "Envelope is no longer a draft"});
          }
          await this.audit(req, sent, "envelope-sent", {actor: `sender:${user?.id}`});
          await this.deliverQuietly(doc.id);
          return {status: sent.status};
        },
        method: "POST",
      },
      status: {
        ...sender,
        handler: async ({doc, user}) => {
          requireOwner(doc, user?.id);
          // Mail that failed at least once and is still pending is a failed delivery; a
          // finalizing envelope that stayed that way past the grace period is being retried.
          const failedMail = new Set(
            doc.outbox
              .filter((e) => e.status === "pending" && e.attempts > 0)
              .map((e) => e.participantId)
          );
          const staleMs = DateTime.now().toMillis() - DateTime.fromJSDate(doc.updated).toMillis();
          return {
            participants: doc.participants.map((p) => ({
              deliveryFailed: !p.signedAt && failedMail.has(p.id),
              id: p.id,
              name: p.name,
              signed: Boolean(p.signedAt),
            })),
            retrying: doc.status === "finalizing" && Boolean(doc.signature) && staleMs > 60_000,
            status: doc.status,
          };
        },
        method: "GET",
      },
      void: {
        ...sender,
        handler: async ({doc, req, user}) => {
          requireOwner(doc, user?.id);
          if (doc.status !== "draft" && doc.status !== "sent") {
            throw new APIError({status: 409, title: "Envelope can no longer be voided"});
          }
          if (doc.status === "draft") {
            doc.status = "voided";
            await saveEnvelope(doc);
            return {status: doc.status};
          }
          // One conditional write, so a void racing the last signature has a single outcome.
          await voidEnvelope({envelopeId: doc.id, ownerId: doc.ownerId});
          await this.audit(req, doc, "voided", {actor: `sender:${user?.id}`});
          const voided = await SigningEnvelope.findExactlyOne({_id: doc._id});
          eraseOutbox(voided);
          await saveEnvelope(voided);
          return {status: voided.status};
        },
        method: "POST",
      },
    };

    // Binary transfer to the scoped upload target `start` returned: a raw PDF body cannot go
    // through a JSON action. The sender owns the draft; the bytes land at the staging key only.
    app.put(
      "/signing/:id/upload",
      express.raw({limit: MAX_UPLOAD_BYTES, type: "application/pdf"}),
      asyncHandler(async (req: Request, res: Response) => {
        noStore(res);
        if (!req.user) {
          throw new APIError({status: 401, title: "Sign in to upload"});
        }
        if (!this.isUploadEnabled()) {
          throw new APIError({status: 403, title: "File uploads are disabled"});
        }
        const id = String(req.params.id);
        const doc = mongoose.isValidObjectId(id)
          ? await SigningEnvelope.findOneOrNone({_id: id})
          : null;
        if (!doc) {
          throw new APIError({status: 404, title: "Envelope not found"});
        }
        requireOwner(doc, req.user.id);
        const bytes: unknown = req.body;
        if (!Buffer.isBuffer(bytes) || bytes.subarray(0, 5).toString() !== "%PDF-") {
          throw new APIError({status: 422, title: "Upload must be a PDF"});
        }
        if (doc.status !== "draft") {
          throw new APIError({status: 409, title: "Envelope is no longer a draft"});
        }
        if (await this.ports.storage.get(stagingKey(doc.id))) {
          throw new APIError({status: 409, title: "An upload is already staged"});
        }
        await this.ports.storage.put(stagingKey(doc.id), bytes);
        res.status(200).json({data: {staged: true}});
      })
    );

    app.use(
      "/signing",
      modelRouter(SigningEnvelope, {
        ...(openApi ? {openApi: openApi as OpenApiMiddleware} : {}),
        collectionActions,
        instanceActions: instanceActions as Record<
          string,
          InstanceActionConfig<unknown, unknown, unknown, unknown>
        >,
        permissions: {create: [], delete: [], list: [], read: [], update: []},
      })
    );
  }
}
