/**
 * T12: the native guest client. A phone has no cookie jar the API trusts, so it proves possession
 * of the device that asked for the code with PKCE (T4's native exchange), keeps the 15-minute
 * scoped bearer in memory only and re-verifies once it is gone.
 */

import {describe, expect, it} from "bun:test";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";

import {createNativeGuestClient, extractInvitation} from "./signingNativeClient";

const INVITATION = "A".repeat(43);
const BASE_URL = "https://api.example.test";

interface Call {
  body: Record<string, unknown>;
  headers: Record<string, string>;
  init: RequestInit;
  url: string;
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}, status});

const makeFetch = (respond: (call: Call) => Response): {calls: Call[]; fetchImpl: typeof fetch} => {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit): Promise<Response> => {
    const call: Call = {
      body: init.body ? JSON.parse(String(init.body)) : {},
      headers: Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ])
      ),
      init,
      url: String(url),
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return {calls, fetchImpl};
};

const s256 = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

describe("extractInvitation", () => {
  it("reads the invitation from the fragment of an https universal link", () => {
    expect(extractInvitation(`https://app.example.test/sign#${INVITATION}`)).toBe(INVITATION);
  });

  it("reads the invitation from the app scheme link", () => {
    expect(extractInvitation(`frontend://sign#${INVITATION}`)).toBe(INVITATION);
  });

  it("never takes a secret from the path or the query string", () => {
    expect(extractInvitation(`https://app.example.test/sign/${INVITATION}`)).toBeUndefined();
    expect(extractInvitation(`https://app.example.test/sign?i=${INVITATION}`)).toBeUndefined();
  });

  it("rejects other routes, malformed fragments and empty links", () => {
    expect(extractInvitation(`https://app.example.test/login#${INVITATION}`)).toBeUndefined();
    expect(extractInvitation("https://app.example.test/sign#short")).toBeUndefined();
    expect(extractInvitation("https://app.example.test/sign")).toBeUndefined();
    expect(extractInvitation("")).toBeUndefined();
    expect(extractInvitation(`/sign#${INVITATION}`)).toBeUndefined();
  });
});

describe("createNativeGuestClient", () => {
  it("retains the HTTP status when recovery fails without JSON", async () => {
    const {fetchImpl} = makeFetch(() => new Response("offline", {status: 503}));
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await expect(client.recoverLink(INVITATION)).rejects.toMatchObject({
      message: "Request failed",
      status: 503,
    });
  });
  it("sends the PKCE challenge, never the verifier, when it asks for the code", async () => {
    const {calls, fetchImpl} = makeFetch(() => jsonResponse(200, {}));
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE_URL}/signing/challenge`);
    expect(calls[0].body.invitation).toBe(INVITATION);
    expect(String(calls[0].body.codeChallenge)).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(calls[0].body.codeVerifier).toBeUndefined();
  });

  it("redeems the code with the verifier that matches the challenge it sent", async () => {
    const {calls, fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(200, {
            data: {
              bearer: "bearer-1",
              envelopeId: "env1",
              expiresAt: "2026-12-19T00:15:00.000Z",
              participantId: "p1",
            },
          })
        : jsonResponse(200, {})
    );
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    const identity = await client.verifyCode(INVITATION, "123456");
    expect(identity).toEqual({envelopeId: "env1", participantId: "p1"});
    const verify = calls[1];
    expect(verify.url).toBe(`${BASE_URL}/signing/verify`);
    expect(verify.body.code).toBe("123456");
    expect(verify.body.invitation).toBe(INVITATION);
    expect(String(verify.body.codeVerifier)).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(s256(String(verify.body.codeVerifier))).toBe(String(calls[0].body.codeChallenge));
  });

  it("uses a fresh PKCE pair for each code request, so a resend rotates it", async () => {
    const {calls, fetchImpl} = makeFetch(() => jsonResponse(200, {}));
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.requestCode(INVITATION);
    expect(calls[0].body.codeChallenge).not.toBe(calls[1].body.codeChallenge);
  });

  it("presents the bearer and the verified identity on review, with no cookies", async () => {
    const {calls, fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return jsonResponse(200, {
          data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
        });
      }
      if (call.url.endsWith("/review")) {
        return jsonResponse(200, {
          data: {assignments: [], digest: "d", pages: [], previewDigest: "pd"},
        });
      }
      return jsonResponse(200, {});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    const review = await client.loadReview();
    expect(review.digest).toBe("d");
    const call = calls.find((c) => c.url.endsWith("/review"));
    expect(call?.headers.authorization).toBe("Bearer bearer-1");
    expect(call?.headers["x-signing-envelope"]).toBe("env1");
    expect(call?.headers["x-signing-participant"]).toBe("p1");
    for (const c of calls) {
      expect(c.init.credentials).not.toBe("include");
    }
  });

  it("never puts the bearer or the invitation in a URL", async () => {
    const {calls, fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(200, {
            data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
          })
        : jsonResponse(200, {data: {}})
    );
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await client.loadReview();
    for (const c of calls) {
      expect(c.url).not.toContain("bearer-1");
      expect(c.url).not.toContain(INVITATION);
    }
  });

  it("rejects a wrong code and holds no session", async () => {
    const {fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(401, {title: "Code is not valid"})
        : jsonResponse(200, {})
    );
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await expect(client.verifyCode(INVITATION, "000000")).rejects.toMatchObject({status: 401});
    expect(client.hasSession()).toBe(false);
  });

  it("keeps nothing for a new client: the session lives in memory only", async () => {
    const {fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(200, {
            data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
          })
        : jsonResponse(200, {})
    );
    const first = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await first.requestCode(INVITATION);
    await first.verifyCode(INVITATION, "123456");
    expect(first.hasSession()).toBe(true);
    // A relaunched app builds a new client; it must start with no session.
    expect(createNativeGuestClient({baseUrl: BASE_URL, fetchImpl}).hasSession()).toBe(false);
  });

  it("drops the session when the server answers 401, so the screen re-verifies", async () => {
    const {fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return jsonResponse(200, {
          data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
        });
      }
      if (call.url.endsWith("/review")) {
        return jsonResponse(401, {title: "Session expired"});
      }
      return jsonResponse(200, {});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await expect(client.loadReview()).rejects.toMatchObject({status: 401});
    expect(client.hasSession()).toBe(false);
  });

  it("an expired session refuses the next call without sending the stale bearer", async () => {
    const {calls, fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return jsonResponse(200, {
          data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
        });
      }
      if (call.url.endsWith("/sign")) {
        return jsonResponse(401, {title: "Session expired"});
      }
      return jsonResponse(200, {data: {status: "ok"}});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await expect(
      client.sign({
        acceptedDisclosure: true,
        digest: "d",
        fields: [{id: "s1", mark: {kind: "typed", text: "Ada"}}],
        intent: true,
        previewDigest: "pd",
        requestId: "req-1",
      })
    ).rejects.toMatchObject({status: 401});
    expect(client.hasSession()).toBe(false);
    const sent = calls.length;
    await expect(client.decline("req-2")).rejects.toMatchObject({status: 401});
    await expect(client.fetchFinalCopy()).rejects.toMatchObject({status: 401});
    expect(calls).toHaveLength(sent);
  });

  it("re-verifying after an expired session presents only the new bearer", async () => {
    let verifies = 0;
    const {calls, fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        verifies++;
        return jsonResponse(200, {
          data: {
            bearer: `bearer-${verifies}`,
            envelopeId: "env1",
            expiresAt: "x",
            participantId: "p1",
          },
        });
      }
      if (call.url.endsWith("/review") && verifies === 1) {
        return jsonResponse(401, {title: "Session expired"});
      }
      return jsonResponse(200, {data: {assignments: [], digest: "d", pages: []}});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "111111");
    await expect(client.loadReview()).rejects.toMatchObject({status: 401});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "222222");
    await client.loadReview();
    const reviews = calls.filter((c) => c.url.endsWith("/review"));
    expect(reviews.map((c) => c.headers.authorization)).toEqual([
      "Bearer bearer-1",
      "Bearer bearer-2",
    ]);
  });

  it("refuses to call the API for a review before any verification", async () => {
    const {calls, fetchImpl} = makeFetch(() => jsonResponse(200, {}));
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await expect(client.loadReview()).rejects.toMatchObject({status: 401});
    expect(calls).toHaveLength(0);
  });

  it("signs and declines with the bearer and the request id", async () => {
    const {calls, fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(200, {
            data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
          })
        : jsonResponse(200, {data: {status: "ok"}})
    );
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await client.decline("req-1");
    const decline = calls.find((c) => c.url.endsWith("/decline"));
    expect(decline?.body).toEqual({requestId: "req-1"});
    expect(decline?.headers.authorization).toBe("Bearer bearer-1");
    await client.sign({
      acceptedDisclosure: true,
      digest: "d",
      fields: [{id: "s1", mark: {kind: "typed", text: "Ada"}}],
      intent: true,
      previewDigest: "pd",
      requestId: "req-2",
    });
    const sign = calls.find((c) => c.url.endsWith("/sign"));
    expect(sign?.headers.authorization).toBe("Bearer bearer-1");
    expect(sign?.body.requestId).toBe("req-2");
  });

  it("fetches the final copy as bytes with the bearer", async () => {
    const {calls, fetchImpl} = makeFetch((call) =>
      call.url.endsWith("/verify")
        ? jsonResponse(200, {
            data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
          })
        : new Response(new Uint8Array([37, 80, 68, 70]), {status: 200})
    );
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    const bytes = await client.fetchFinalCopy();
    expect(Array.from(bytes)).toEqual([37, 80, 68, 70]);
    const call = calls.find((c) => c.url.endsWith("/retrieve"));
    expect(call?.url).toBe(`${BASE_URL}/signing/env1/retrieve`);
    expect(call?.body).toEqual({kind: "final"});
    expect(call?.headers.authorization).toBe("Bearer bearer-1");
  });

  it("recovers an interrupted session by posting the original invitation", async () => {
    const {calls, fetchImpl} = makeFetch(() => jsonResponse(200, {}));
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.recoverLink(INVITATION);
    expect(calls[0].url).toBe(`${BASE_URL}/signing/recover`);
    expect(calls[0].body).toEqual({invitation: INVITATION});
  });

  it("source never writes the bearer to persistent storage", () => {
    const source = readFileSync(new URL("./signingNativeClient.ts", import.meta.url), "utf8");
    for (const banned of ["AsyncStorage", "SecureStore", "localStorage", "MMKV", "expo-sqlite"]) {
      expect(source).not.toContain(banned);
    }
  });
});

describe("native guest client review pages", () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const verified = jsonResponse(200, {
    data: {bearer: "bearer-1", envelopeId: "env1", expiresAt: "x", participantId: "p1"},
  });
  const reviewed = jsonResponse(200, {
    data: {
      assignments: [],
      digest: "d",
      pages: [
        {height: 792, width: 612},
        {height: 792, width: 612},
      ],
      previewDigest: "pd",
    },
  });
  const pngResponse = (): Response =>
    new Response(PNG_BYTES, {headers: {"content-type": "image/png"}, status: 200});

  it("loads every frozen page with the bearer and hands back displayable images", async () => {
    const {calls, fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return verified.clone();
      }
      if (call.url.endsWith("/review")) {
        return reviewed.clone();
      }
      if (call.url.endsWith("/retrieve")) {
        return pngResponse();
      }
      return jsonResponse(200, {});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    const review = await client.loadReview();
    expect(review.pages).toHaveLength(2);
    const expected = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
    for (const page of review.pages) {
      expect(page.imageUrl).toBe(expected);
    }
    const pageCalls = calls.filter((c) => c.url.endsWith("/retrieve"));
    expect(pageCalls.map((c) => c.body)).toEqual([{page: 0}, {page: 1}]);
    for (const c of pageCalls) {
      expect(c.url).toBe(`${BASE_URL}/signing/env1/retrieve`);
      expect(c.headers.authorization).toBe("Bearer bearer-1");
      expect(c.headers["x-signing-envelope"]).toBe("env1");
      expect(c.headers["x-signing-participant"]).toBe("p1");
      expect(c.init.credentials).toBe("omit");
    }
  });

  it("fails the review when any page cannot be loaded", async () => {
    const {fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return verified.clone();
      }
      if (call.url.endsWith("/review")) {
        return reviewed.clone();
      }
      if (call.url.endsWith("/retrieve")) {
        return call.body.page === 1 ? jsonResponse(404, {title: "Page not found"}) : pngResponse();
      }
      return jsonResponse(200, {});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await expect(client.loadReview()).rejects.toMatchObject({status: 404});
  });

  it("fails the review when a page is not a PNG image", async () => {
    const {fetchImpl} = makeFetch((call) => {
      if (call.url.endsWith("/verify")) {
        return verified.clone();
      }
      if (call.url.endsWith("/review")) {
        return reviewed.clone();
      }
      if (call.url.endsWith("/retrieve")) {
        return new Response("<html>", {status: 200});
      }
      return jsonResponse(200, {});
    });
    const client = createNativeGuestClient({baseUrl: BASE_URL, fetchImpl});
    await client.requestCode(INVITATION);
    await client.verifyCode(INVITATION, "123456");
    await expect(client.loadReview()).rejects.toMatchObject({name: "GuestApiError"});
  });
});
