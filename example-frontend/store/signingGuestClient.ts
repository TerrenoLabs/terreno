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

interface GuestSpot {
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
  /** The disclosure frozen into the envelope at send; the digest binds this exact text. */
  disclosure?: {text: string; version: string};
  /** The statement of intent frozen with the disclosure. */
  intent?: string;
  /** Every page carries its frozen image; a review with a missing page is never returned. */
  pages: {width: number; height: number; imageUrl: string}[];
  previewDigest: string;
}

/** What the review route answers with: page sizes only. The images are fetched one by one. */
export type GuestReviewSummary = Omit<GuestReview, "pages"> & {
  pages?: {width: number; height: number}[];
};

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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BASE64_CHUNK = 0x8000;

/**
 * Turns a fetched page into an image source that works in a browser and on a phone. Anything
 * that is not a PNG (an error page, a proxy's HTML) is refused, so it is never shown as a page.
 */
export const pngDataUrl = (bytes: Uint8Array): string => {
  if (bytes.length <= PNG_SIGNATURE.length || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new GuestApiError(502, "The document page could not be loaded");
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  }
  return `data:image/png;base64,${btoa(binary)}`;
};

/**
 * Completes a review with the frozen image of every page. Any page that fails rejects the whole
 * review, so the signer is never offered a document they cannot see in full.
 */
export const withPageImages = async (
  summary: GuestReviewSummary,
  fetchPage: (page: number) => Promise<Uint8Array>
): Promise<GuestReview> => {
  const sizes = summary.pages ?? [];
  const pages = await Promise.all(
    sizes.map(async (size, page) => ({...size, imageUrl: pngDataUrl(await fetchPage(page))}))
  );
  return {...summary, pages};
};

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

const retrieve = (identity: GuestIdentity, body: unknown): Promise<Response> =>
  fetch(`${baseUrl}/signing/${encodeURIComponent(identity.envelopeId)}/retrieve`, {
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      "x-signing-envelope": identity.envelopeId,
      "x-signing-participant": identity.participantId,
    },
    method: "POST",
  });

/** Loads what the recipient signs: their own spots and the frozen image of every page. */
export const loadReview = async (identity: GuestIdentity): Promise<GuestReview> => {
  const summary = (await post<GuestReviewSummary>("/signing/review", {}, identity)).data;
  return withPageImages(summary, async (page) => {
    const res = await retrieve(identity, {page});
    if (!res.ok) {
      throw new GuestApiError(res.status, "The document page could not be loaded");
    }
    return new Uint8Array(await res.arrayBuffer());
  });
};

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
  const res = await retrieve(identity, {kind: "final"});
  if (!res.ok) {
    throw new GuestApiError(res.status, "The final copy is not available yet");
  }
  return await res.blob();
};
