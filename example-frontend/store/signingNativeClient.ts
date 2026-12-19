/**
 * Request client for guest signing inside the iOS and Android app. A phone has no cookie jar the
 * API trusts, so the guest proves it is the device that asked for the code with PKCE: the code
 * request carries only the S256 challenge, the verify call carries the verifier, and the API
 * answers with a short-lived scoped bearer. The bearer lives in this closure only. It is never
 * written to disk, so a relaunched app starts with no session and verifies again.
 */
import type {
  GuestIdentity,
  GuestMark,
  GuestReview,
  GuestReviewSummary,
} from "@/store/signingGuestClient";
import {GuestApiError, withPageImages} from "@/store/signingGuestClient";

interface PkcePair {
  challenge: string;
  verifier: string;
}

export interface NativeGuestClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

interface NativeSignInput {
  acceptedDisclosure: true;
  digest: string;
  fields: {id: string; mark: GuestMark}[];
  intent: true;
  previewDigest: string;
  requestId: string;
}

export interface NativeGuestClient {
  decline: (requestId: string) => Promise<{status: string}>;
  fetchFinalCopy: () => Promise<Uint8Array>;
  hasSession: () => boolean;
  loadReview: () => Promise<GuestReview>;
  recoverLink: (invitation: string) => Promise<void>;
  requestCode: (invitation: string) => Promise<void>;
  sign: (input: NativeSignInput) => Promise<{status: string}>;
  verifyCode: (invitation: string, code: string) => Promise<GuestIdentity>;
}

const INVITATION_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const SIGN_PATH = /^\/sign\/?$/;

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** A fresh S256 PKCE pair: 43-character verifier and base64url(SHA-256(verifier)). */
const createPkcePair = async (): Promise<PkcePair> => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && globalThis.crypto.getRandomValues) {
    const verifier = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return {challenge: toBase64Url(new Uint8Array(digest)), verifier};
  }
  // Hermes has no WebCrypto; expo-crypto supplies the same primitives natively.
  const Crypto = await import("expo-crypto");
  const verifier = toBase64Url(Crypto.getRandomBytes(32));
  const hash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, {
    encoding: Crypto.CryptoEncoding.BASE64,
  });
  return {
    challenge: hash.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    verifier,
  };
};

/**
 * Reads the invitation from a universal link or app-scheme link. The secret travels only in the
 * fragment; a path or query value is never accepted, because those reach servers and logs.
 */
export const extractInvitation = (url: string): string | undefined => {
  const hashIndex = url.indexOf("#");
  if (hashIndex < 0) {
    return undefined;
  }
  const beforeHash = url.slice(0, hashIndex);
  const fragment = url.slice(hashIndex + 1);
  if (!INVITATION_SHAPE.test(fragment)) {
    return undefined;
  }
  const withoutQuery = beforeHash.split("?")[0];
  const schemeEnd = withoutQuery.indexOf("://");
  if (schemeEnd < 0) {
    return undefined;
  }
  const rest = withoutQuery.slice(schemeEnd + 3);
  const slash = rest.indexOf("/");
  const path = slash < 0 ? "" : rest.slice(slash);
  const isAppScheme = !/^https?$/i.test(withoutQuery.slice(0, schemeEnd));
  // frontend://sign puts "sign" in the host position; https links carry it in the path.
  const route = isAppScheme && slash < 0 ? `/${rest}` : path;
  return SIGN_PATH.test(route) ? fragment : undefined;
};

export const createNativeGuestClient = ({
  baseUrl,
  fetchImpl = fetch,
}: NativeGuestClientOptions): NativeGuestClient => {
  let bearer: string | undefined;
  let identity: GuestIdentity | undefined;
  let pendingVerifier: string | undefined;

  const dropSession = (): void => {
    bearer = undefined;
    identity = undefined;
  };

  const send = async (path: string, body: unknown, authed: boolean): Promise<Response> => {
    const headers: Record<string, string> = {"content-type": "application/json"};
    if (authed) {
      if (!bearer || !identity) {
        throw new GuestApiError(401, "Verify your code first");
      }
      headers.authorization = `Bearer ${bearer}`;
      headers["x-signing-envelope"] = identity.envelopeId;
      headers["x-signing-participant"] = identity.participantId;
    }
    const res = await fetchImpl(`${baseUrl}${path}`, {
      body: JSON.stringify(body),
      credentials: "omit",
      headers,
      method: "POST",
    });
    if (!res.ok) {
      if (authed && res.status === 401) {
        dropSession();
      }
      const payload = (await res.json().catch(() => ({}))) as {title?: string};
      throw new GuestApiError(res.status, payload.title ?? "Request failed");
    }
    return res;
  };

  const sendJson = async <T>(path: string, body: unknown, authed: boolean): Promise<T> => {
    const res = await send(path, body, authed);
    const payload = (await res.json().catch(() => ({}))) as {data?: T};
    return payload.data as T;
  };

  return {
    decline: (requestId) => sendJson("/signing/decline", {requestId}, true),
    fetchFinalCopy: async () => {
      const envelopeId = identity?.envelopeId ?? "";
      const res = await send(
        `/signing/${encodeURIComponent(envelopeId)}/retrieve`,
        {kind: "final"},
        true
      );
      return new Uint8Array(await res.arrayBuffer());
    },
    hasSession: () => bearer !== undefined,
    loadReview: async () => {
      const summary = await sendJson<GuestReviewSummary>("/signing/review", {}, true);
      const path = `/signing/${encodeURIComponent(identity?.envelopeId ?? "")}/retrieve`;
      return withPageImages(summary, async (page) => {
        const res = await send(path, {page}, true);
        return new Uint8Array(await res.arrayBuffer());
      });
    },
    recoverLink: async (invitation) => {
      await send("/signing/recover", {invitation}, false);
    },
    requestCode: async (invitation) => {
      // Each request rotates the pair, so only the newest code can be redeemed by this device.
      const pair = await createPkcePair();
      await send("/signing/challenge", {codeChallenge: pair.challenge, invitation}, false);
      pendingVerifier = pair.verifier;
    },
    sign: (input) => sendJson("/signing/sign", input, true),
    verifyCode: async (invitation, code) => {
      const result = await sendJson<GuestIdentity & {bearer: string; expiresAt: string}>(
        "/signing/verify",
        {code, codeVerifier: pendingVerifier, invitation},
        false
      );
      bearer = result.bearer;
      identity = {envelopeId: result.envelopeId, participantId: result.participantId};
      pendingVerifier = undefined;
      return identity;
    },
  };
};
