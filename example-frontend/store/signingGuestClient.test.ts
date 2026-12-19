/**
 * The web guest client loads the frozen pages a verified recipient reviews. A page image needs
 * the session cookie and the tab's identity headers, so it is fetched, never used as an img src.
 */
import {afterEach, describe, expect, it} from "bun:test";

import {
  declineRequest,
  fetchFinalCopy,
  isInvitationShape,
  loadReview,
  recoverLink,
  requestCode,
  submitSignature,
  verifyCode,
} from "./signingGuestClient";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const IDENTITY = {envelopeId: "env1", participantId: "p1"};

interface Call {
  body: Record<string, unknown>;
  init: RequestInit;
  url: string;
}

const realFetch = globalThis.fetch;

const stubFetch = (respond: (call: Call) => Response): Call[] => {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit): Promise<Response> => {
    const call = {body: JSON.parse(String(init.body ?? "{}")), init, url: String(url)};
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return calls;
};

const reviewResponse = (): Response =>
  new Response(
    JSON.stringify({
      data: {
        assignments: [],
        digest: "d",
        pages: [
          {height: 792, width: 612},
          {height: 500, width: 400},
        ],
        previewDigest: "pd",
      },
    }),
    {status: 200}
  );

describe("web guest client", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("loads every frozen page with the session cookie and identity headers", async () => {
    const calls = stubFetch((call) =>
      call.url.endsWith("/review") ? reviewResponse() : new Response(PNG_BYTES, {status: 200})
    );
    const review = await loadReview(IDENTITY);
    const expected = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
    expect(review.pages).toEqual([
      {height: 792, imageUrl: expected, width: 612},
      {height: 500, imageUrl: expected, width: 400},
    ]);
    const pageCalls = calls.filter((c) => c.url.endsWith("/signing/env1/retrieve"));
    expect(pageCalls.map((c) => c.body)).toEqual([{page: 0}, {page: 1}]);
    for (const c of pageCalls) {
      const headers = c.init.headers as Record<string, string>;
      expect(c.init.credentials).toBe("include");
      expect(c.init.cache).toBe("no-store");
      expect(headers["x-signing-envelope"]).toBe("env1");
      expect(headers["x-signing-participant"]).toBe("p1");
    }
  });

  it("fails the review when a page is refused", async () => {
    stubFetch((call) =>
      call.url.endsWith("/review")
        ? reviewResponse()
        : new Response(JSON.stringify({title: "Envelope not found"}), {status: 404})
    );
    await expect(loadReview(IDENTITY)).rejects.toMatchObject({name: "GuestApiError", status: 404});
  });

  it("fails the review when a page is not a PNG image", async () => {
    stubFetch((call) =>
      call.url.endsWith("/review") ? reviewResponse() : new Response("<html>", {status: 200})
    );
    await expect(loadReview(IDENTITY)).rejects.toMatchObject({name: "GuestApiError"});
  });
  it("keeps the invitation in POST bodies and accepts empty challenge and recovery responses", async () => {
    const invitation = "A".repeat(43);
    expect(isInvitationShape(invitation)).toBe(true);
    expect(isInvitationShape(`${invitation}=`)).toBe(false);
    const calls = stubFetch(({url}) =>
      url.endsWith("/verify") ? Response.json({data: IDENTITY}) : new Response(null, {status: 204})
    );
    await recoverLink(invitation);
    await requestCode(invitation);
    expect(await verifyCode(invitation, "012345")).toEqual(IDENTITY);
    expect(calls.map(({url, body}) => [url.split("/").at(-1), body])).toEqual([
      ["recover", {invitation}],
      ["challenge", {invitation}],
      ["verify", {code: "012345", invitation}],
    ]);
    for (const {url, init} of calls) {
      expect(url).not.toContain(invitation);
      expect(init.method).toBe("POST");
      expect(init.credentials).toBe("include");
      expect(init.headers).toEqual({"content-type": "application/json"});
    }
  });
  it("preserves the status when a proxy returns a non-JSON error", async () => {
    stubFetch(() => new Response("offline", {status: 503}));
    await expect(loadReview(IDENTITY)).rejects.toMatchObject({
      message: "Request failed",
      status: 503,
    });
  });
  it("binds sign and decline requests to the verified tab and their request IDs", async () => {
    const input = {
      acceptedDisclosure: true,
      digest: "d",
      fields: [{id: "f", mark: {kind: "typed" as const, text: "Sam"}}],
      intent: true,
      previewDigest: "pd",
      requestId: "r1",
    } satisfies Parameters<typeof submitSignature>[1];
    const calls = stubFetch(({url}) =>
      Response.json({data: {status: url.endsWith("/sign") ? "signed" : "declined"}})
    );
    expect(await submitSignature(IDENTITY, input)).toEqual({status: "signed"});
    expect(await declineRequest(IDENTITY, "r2")).toEqual({status: "declined"});
    expect(calls.map(({body}) => body)).toEqual([input, {requestId: "r2"}]);
    expect(calls[1].url).toEndWith("/signing/decline");
    for (const {init} of calls) {
      expect(init.headers).toMatchObject({
        "x-signing-envelope": "env1",
        "x-signing-participant": "p1",
      });
    }
  });
  it("returns only a successful final copy as a blob", async () => {
    const calls = stubFetch(() => new Response("%PDF"));
    expect(await (await fetchFinalCopy(IDENTITY)).text()).toBe("%PDF");
    expect(calls[0].body).toEqual({kind: "final"});
    expect(calls[0].init.cache).toBe("no-store");
    stubFetch(() => new Response(null, {status: 409}));
    await expect(fetchFinalCopy(IDENTITY)).rejects.toMatchObject({status: 409});
  });
});
