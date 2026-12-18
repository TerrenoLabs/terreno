/**
 * SigningApp plugin for @terreno/api.
 *
 * Mounts `/signing` actions that carry one PDF from upload through placement, invitation,
 * recipient verification, signing and a sealed receipt. All I/O goes through injected ports
 * (`SigningPorts`); registration throws when a port is missing so a host cannot run unsealed.
 */
import {createHash, randomBytes, randomInt, timingSafeEqual} from "node:crypto";
import type {Application, Request, Response} from "express";
import {DateTime} from "luxon";
import type {CollectionActionConfig, InstanceActionConfig} from "../actions";
import {modelRouter} from "../api";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import type {TerrenoPlugin} from "../terrenoPlugin";
import type {
  SigningEnvelopeDocument,
  SigningMark,
  SigningParticipant,
  SigningSpot,
} from "../types/models/signingTypes";
import {z} from "../zodOpenApi";
import {SIGNING_PORT_NAMES, type SigningAppOptions, type SigningPorts} from "./contracts";
import {SigningEnvelope} from "./signingEnvelope";

const SESSION_COOKIE = "signing_session";
const CODE_TTL_MINUTES = 10;
const MAX_CODE_ATTEMPTS = 5;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

const hashesMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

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

const noStore = (res: Response): void => {
  res.setHeader("Cache-Control", "no-store");
};

const stagingKey = (envelopeId: string): string => `staging/${envelopeId}`;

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
const challengeBody = z.object({invitation: z.string().min(1)}).strict();
const verifyBody = z.object({code: z.string().min(1), invitation: z.string().min(1)}).strict();
const signBody = z
  .object({
    acceptedDisclosure: z.literal(true),
    digest: z.string().min(1),
    fields: z.array(
      z.object({
        id: z.string().min(1),
        mark: z.object({kind: z.string(), text: z.string().optional()}),
      })
    ),
    intent: z.literal(true),
    requestId: z.string().min(1),
  })
  .strict();
const retrieveBody = z.object({kind: z.literal("receipt")}).strict();

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const requireOwner = (doc: SigningEnvelopeDocument, userId: string | undefined): void => {
  if (!userId || doc.ownerId !== userId) {
    throw new APIError({status: 404, title: "Envelope not found"});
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

const envelopeDigest = (doc: SigningEnvelopeDocument): string =>
  sha256(
    JSON.stringify({
      envelopeId: doc.id,
      pages: doc.pages,
      participants: doc.participants.map((p) => ({email: p.email, id: p.id})),
      spots: doc.spots,
    })
  );

const findByInvitation = async (invitation: string): Promise<SigningEnvelopeDocument> => {
  const hash = sha256(invitation);
  const doc = await SigningEnvelope.findOneOrNone({
    participants: {$elemMatch: {invitationHash: hash}},
    status: "sent",
  });
  if (!doc) {
    throw new APIError({status: 401, title: "Invitation is not valid"});
  }
  return doc;
};

const invitationParticipant = (
  doc: SigningEnvelopeDocument,
  invitation: string
): SigningParticipant => {
  const hash = sha256(invitation);
  const participant = doc.participants.find((p) => p.invitationHash === hash);
  if (!participant) {
    throw new APIError({status: 401, title: "Invitation is not valid"});
  }
  return participant;
};

const sessionFor = async (
  req: Request
): Promise<{doc: SigningEnvelopeDocument; participant: SigningParticipant}> => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) {
    throw new APIError({status: 401, title: "Verification required"});
  }
  const hash = sha256(token);
  const doc = await SigningEnvelope.findOneOrNone({
    participants: {$elemMatch: {sessionHashes: hash}},
    status: {$in: ["sent", "finalizing", "completed"]},
  });
  const participant = doc?.participants.find((p) => p.sessionHashes.includes(hash));
  if (!doc || !participant) {
    throw new APIError({status: 401, title: "Verification required"});
  }
  return {doc, participant};
};

export class SigningApp implements TerrenoPlugin {
  private readonly ports: SigningPorts;

  constructor(options: SigningAppOptions) {
    this.ports = assertPorts(options.ports);
  }

  /** Seals an envelope once every participant has signed. */
  private async finalize(doc: SigningEnvelopeDocument): Promise<void> {
    doc.status = "finalizing";
    doc.digest = envelopeDigest(doc);
    await doc.save();
    const signature = await this.ports.signer.sign(doc.digest);
    doc.signature = signature;
    doc.status = "completed";
    doc.markModified("signature");
    await doc.save();
    await this.ports.storage.put(`final/${doc.id}`, Buffer.from(JSON.stringify(plain(doc))));
    await this.ports.jobs.enqueue({envelopeId: doc.id, kind: "completed"});
  }

  register(app: Application): void {
    const guest = {allowAnonymous: true, permissions: [Permissions.IsAny]};
    const sender = {permissions: [Permissions.IsAuthenticated]};

    const collectionActions: Record<string, CollectionActionConfig<unknown, unknown, unknown>> = {
      challenge: {
        ...guest,
        body: challengeBody,
        handler: async ({body}) => {
          const {invitation} = body as z.infer<typeof challengeBody>;
          const doc = await findByInvitation(invitation);
          const participant = invitationParticipant(doc, invitation);
          const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
          participant.codeHash = sha256(code);
          participant.codeExpires = DateTime.now().plus({minutes: CODE_TTL_MINUTES}).toJSDate();
          participant.codeAttempts = 0;
          doc.markModified("participants");
          await doc.save();
          await this.ports.mail.send({code, to: participant.email});
          return {sent: true};
        },
        method: "POST",
      },
      review: {
        ...guest,
        handler: async ({req, res}) => {
          noStore(res);
          const {doc, participant} = await sessionFor(req);
          return {
            assignments: doc.spots.filter((spot) => spot.participantId === participant.id),
            digest: envelopeDigest(doc),
            pages: doc.pages,
          };
        },
        method: "POST",
      },
      sign: {
        ...guest,
        body: signBody,
        handler: async ({body, req, res}) => {
          noStore(res);
          const input = body as z.infer<typeof signBody>;
          const {doc, participant} = await sessionFor(req);
          if (participant.signedAt) {
            if (participant.requestId === input.requestId) {
              return {status: doc.status};
            }
            throw new APIError({status: 409, title: "Already signed"});
          }
          if (doc.status !== "sent") {
            throw new APIError({status: 409, title: "Envelope is not open for signing"});
          }
          if (!hashesMatch(input.digest, envelopeDigest(doc))) {
            throw new APIError({code: "stale-digest", status: 409, title: "Document changed"});
          }
          const assigned = doc.spots
            .filter((spot) => spot.participantId === participant.id)
            .map((spot) => spot.id)
            .sort();
          const submitted = input.fields.map((field) => field.id).sort();
          if (JSON.stringify(assigned) !== JSON.stringify(submitted)) {
            throw new APIError({status: 400, title: "Fields do not match the assigned spots"});
          }
          participant.signedAt = DateTime.now().toJSDate();
          participant.requestId = input.requestId;
          const marks: SigningMark[] = input.fields.map((field) => ({
            id: field.id,
            mark: field.mark,
          }));
          doc.marks.push(...marks);
          doc.markModified("participants");
          doc.markModified("marks");
          await doc.save();
          if (doc.participants.every((p) => p.signedAt)) {
            await this.finalize(doc);
          }
          return {status: doc.status};
        },
        method: "POST",
      },
      start: {
        ...sender,
        handler: async ({user}) => {
          const doc = await SigningEnvelope.create({ownerId: user?.id});
          return {id: doc.id, upload: {key: stagingKey(doc.id)}};
        },
        method: "POST",
      },
      verify: {
        ...guest,
        body: verifyBody,
        handler: async ({body, res}) => {
          noStore(res);
          const input = body as z.infer<typeof verifyBody>;
          const doc = await findByInvitation(input.invitation);
          const participant = invitationParticipant(doc, input.invitation);
          const attempts = participant.codeAttempts ?? 0;
          const isExpired =
            !participant.codeExpires ||
            DateTime.fromJSDate(participant.codeExpires) < DateTime.now();
          if (!participant.codeHash || isExpired || attempts >= MAX_CODE_ATTEMPTS) {
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          if (!hashesMatch(sha256(input.code), participant.codeHash)) {
            participant.codeAttempts = attempts + 1;
            doc.markModified("participants");
            await doc.save();
            throw new APIError({status: 401, title: "Code is not valid"});
          }
          const session = randomBytes(32).toString("base64url");
          participant.sessionHashes.push(sha256(session));
          participant.codeHash = undefined;
          doc.markModified("participants");
          await doc.save();
          res.cookie(SESSION_COOKIE, session, {
            httpOnly: true,
            sameSite: "strict",
            secure: process.env.NODE_ENV === "production",
          });
          return {envelopeId: doc.id, participantId: participant.id};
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
          doc.pages = pages;
          doc.revision += 1;
          doc.markModified("pages");
          await doc.save();
          return {pages: doc.pages, revision: doc.revision};
        },
        method: "POST",
      },
      retrieve: {
        ...sender,
        body: retrieveBody,
        handler: async ({doc, res, user}) => {
          requireOwner(doc, user?.id);
          if (doc.status !== "completed") {
            throw new APIError({status: 409, title: "Envelope is not complete"});
          }
          noStore(res);
          const receipt = {
            digest: doc.digest,
            envelopeId: doc.id,
            participants: doc.participants.map((p) => ({
              email: p.email,
              name: p.name,
              signedAt: p.signedAt ? DateTime.fromJSDate(p.signedAt).toISO() : null,
            })),
            signature: doc.signature,
          };
          // Served as a download so no intermediary caches or renders it inline.
          res
            .status(200)
            .type("application/octet-stream")
            .send(Buffer.from(JSON.stringify(receipt)));
        },
        method: "POST",
      },
      saveDraft: {
        ...sender,
        body: saveDraftBody,
        handler: async ({body, doc, user}) => {
          requireOwner(doc, user?.id);
          const input = body as z.infer<typeof saveDraftBody>;
          requireDraft(doc, input.revision);
          const ids = new Set(input.participants.map((p) => p.id));
          const isConsistent =
            ids.size === input.participants.length &&
            input.spots.every(
              (spot) => ids.has(spot.participantId) && spot.page < Math.max(doc.pages.length, 1)
            );
          if (!isConsistent) {
            throw new APIError({status: 400, title: "Spots must reference listed participants"});
          }
          doc.participants = input.participants.map((p) => ({
            email: p.email.trim().toLowerCase(),
            id: p.id,
            name: p.name,
            sessionHashes: [],
          }));
          doc.spots = input.spots as SigningSpot[];
          doc.revision += 1;
          doc.markModified("participants");
          doc.markModified("spots");
          await doc.save();
          return {revision: doc.revision};
        },
        method: "POST",
      },
      send: {
        ...sender,
        body: revisionBody,
        handler: async ({body, doc, user}) => {
          requireOwner(doc, user?.id);
          requireDraft(doc, (body as z.infer<typeof revisionBody>).revision);
          const hasWork =
            doc.pages.length > 0 &&
            doc.participants.length > 0 &&
            doc.participants.every((p) => doc.spots.some((s) => s.participantId === p.id));
          if (!hasWork) {
            throw new APIError({
              status: 400,
              title: "Every participant needs a spot on a prepared document",
            });
          }
          const invitations = doc.participants.map((participant) => {
            const invitation = randomBytes(32).toString("base64url");
            participant.invitationHash = sha256(invitation);
            return {invitation, to: participant.email};
          });
          doc.status = "sent";
          doc.markModified("participants");
          await doc.save();
          for (const message of invitations) {
            await this.ports.mail.send(message);
          }
          return {status: doc.status};
        },
        method: "POST",
      },
      status: {
        ...sender,
        handler: async ({doc, user}) => {
          requireOwner(doc, user?.id);
          return {
            participants: doc.participants.map((p) => ({id: p.id, signed: Boolean(p.signedAt)})),
            status: doc.status,
          };
        },
        method: "GET",
      },
    };

    app.use(
      "/signing",
      modelRouter(SigningEnvelope, {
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
