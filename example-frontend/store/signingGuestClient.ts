/**
 * Request client for the public guest signing routes. A guest has no app account, so this never
 * uses the app's auth provider: identity is the HttpOnly session cookie the verify call sets.
 * Each tab also names the envelope and recipient it verified as, so the server rejects a session
 * that another recipient's verification replaced in the same browser.
 */
import {baseUrl} from "@terreno/syncdb/config";

export interface GuestIdentity {
  envelopeId: string;
  participantId: string;
}

export interface GuestSpot {
  id: string;
  type: string;
  label?: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GuestReview {
  assignments: GuestSpot[];
  digest: string;
  pages: {width: number; height: number}[];
  previewDigest: string;
}

export type GuestMark =
  | {kind: "typed"; text: string}
  | {kind: "value"; text: string}
  | {kind: "drawn"; png: string};

export class GuestApiError extends Error {
  status: number;
  constructor(status: number, title: string) {
    super(title);
    this.name = "GuestApiError";
    this.status = status;
  }
}

const NEW_SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** True when a link has the shape of an invitation; anything else cannot match a recipient. */
export const isInvitationShape = (invitation: string): boolean => NEW_SECRET_SHAPE.test(invitation);

const post = async <T>(
  path: string,
  body: unknown,
  identity?: GuestIdentity
): Promise<{data: T}> => {
  const res = await fetch(`${baseUrl}${path}`, {
    body: JSON.stringify(body),
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(identity
        ? {
            "x-signing-envelope": identity.envelopeId,
            "x-signing-participant": identity.participantId,
          }
        : {}),
    },
    method: "POST",
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as {title?: string};
    throw new GuestApiError(res.status, payload.title ?? "Request failed");
  }
  return (await res.json().catch(() => ({data: undefined}))) as {data: T};
};

export const requestCode = async (invitation: string): Promise<void> => {
  await post("/signing/challenge", {invitation});
};

export const verifyCode = async (invitation: string, code: string): Promise<GuestIdentity> =>
  (await post<GuestIdentity>("/signing/verify", {code, invitation})).data;

export const recoverLink = async (invitation: string): Promise<void> => {
  await post("/signing/recover", {invitation});
};

export const loadReview = async (identity: GuestIdentity): Promise<GuestReview> =>
  (await post<GuestReview>("/signing/review", {}, identity)).data;

export const submitSignature = async (
  identity: GuestIdentity,
  input: {
    acceptedDisclosure: true;
    digest: string;
    fields: {id: string; mark: GuestMark}[];
    intent: true;
    previewDigest: string;
    requestId: string;
  }
): Promise<{status: string}> =>
  (await post<{status: string}>("/signing/sign", input, identity)).data;

export const declineRequest = async (
  identity: GuestIdentity,
  requestId: string
): Promise<{status: string}> =>
  (await post<{status: string}>("/signing/decline", {requestId}, identity)).data;

/** Fetches the final copy as a blob; the caller saves it. */
export const fetchFinalCopy = async (identity: GuestIdentity): Promise<Blob> => {
  const res = await fetch(
    `${baseUrl}/signing/${encodeURIComponent(identity.envelopeId)}/retrieve`,
    {
      body: JSON.stringify({kind: "final"}),
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-signing-envelope": identity.envelopeId,
        "x-signing-participant": identity.participantId,
      },
      method: "POST",
    }
  );
  if (!res.ok) {
    throw new GuestApiError(res.status, "The final copy is not available yet");
  }
  return await res.blob();
};
