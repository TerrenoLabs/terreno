/**
 * E1: HTTP-only proof of the signing API on the configured example backend.
 *
 * Needs the backend started with SIGNING_ENABLED=true and these non-production host endpoints
 * (mounted by the example runtime next to the in-memory mail provider):
 *   GET  /signing/test/mailbox          -> {data: Mail[]}  every message the provider accepted
 *   POST /signing/test/worker/restart   -> 200  drops the in-process worker/runtime state and
 *                                          redelivers pending mail, as a process restart would
 *   POST /signing/test/drain {enabled}  -> 200  switches drain mode (new sends refused with 503)
 * Runs in the integrated roast, not the fast tier.
 */
import {expect, test} from "@playwright/test";
import {ADMIN_USER, TEST_USER} from "./fixtures/testUsers";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
);

interface Mail {
  code?: string;
  invitation?: string;
  to: string;
}

const mailbox = async (request: import("@playwright/test").APIRequestContext): Promise<Mail[]> => {
  const res = await request.get(`${API_URL}/signing/test/mailbox`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as {data: Mail[]}).data;
};

type Request = import("@playwright/test").APIRequestContext;

const post = (request: Request, path: string, data: unknown, headers?: Record<string, string>) =>
  request.post(`${API_URL}${path}`, {data, headers});

const ownerHeaders = async (request: Request): Promise<Record<string, string>> => {
  const token = await signUpOrSignInBetterAuth(request, {
    email: ADMIN_USER.email,
    name: ADMIN_USER.name,
    password: ADMIN_USER.password,
  });
  return {authorization: `Bearer ${token}`};
};

/** Starts, uploads, prepares and saves a one-signer draft; returns its id and revision. */
const createDraft = async (
  request: Request,
  owner: Record<string, string>,
  guestEmail: string
): Promise<{id: string; revision: number}> => {
  const started = await post(request, "/signing/start", {}, owner);
  expect(started.status()).toBe(200);
  const id = ((await started.json()) as {data: {id: string}}).data.id;
  const upload = await request.put(`${API_URL}/signing/${id}/upload`, {
    data: MINIMAL_PDF,
    headers: {...owner, "content-type": "application/pdf"},
  });
  expect(upload.ok()).toBe(true);
  const prepared = await post(request, `/signing/${id}/prepare`, {revision: 0}, owner);
  expect(prepared.status()).toBe(200);
  const revision = ((await prepared.json()) as {data: {revision: number}}).data.revision;
  const saved = await post(
    request,
    `/signing/${id}/saveDraft`,
    {
      participants: [{email: guestEmail, id: "p1", name: "Guest"}],
      revision,
      spots: [
        {h: 0.1, id: "s1", page: 0, participantId: "p1", type: "signature", w: 0.3, x: 0.1, y: 0.1},
      ],
    },
    owner
  );
  expect(saved.status()).toBe(200);
  const draft = await request.get(`${API_URL}/signing/${id}/draft`, {headers: owner});
  return {id, revision: ((await draft.json()) as {data: {revision: number}}).data.revision};
};

const sendDraft = (
  request: Request,
  owner: Record<string, string>,
  draft: {id: string; revision: number}
) => post(request, `/signing/${draft.id}/send`, {revision: draft.revision}, owner);

const invitationFor = async (request: Request, email: string): Promise<string> => {
  const invitation = (await mailbox(request)).find(
    (m) => m.to === email && m.invitation
  )?.invitation;
  expect(invitation).toBeTruthy();
  return String(invitation);
};

/** Verifies the guest with the mailed code and signs the only spot. */
const guestSigns = async (
  request: Request,
  invitation: string,
  requestId: string
): Promise<void> => {
  expect((await post(request, "/signing/challenge", {invitation})).status()).toBe(200);
  const code = [...(await mailbox(request))].reverse().find((m) => m.code)?.code;
  expect((await post(request, "/signing/verify", {code, invitation})).status()).toBe(200);
  const review = (
    (await (await post(request, "/signing/review", {})).json()) as {
      data: {digest: string; previewDigest: string};
    }
  ).data;
  const signed = await post(request, "/signing/sign", {
    acceptedDisclosure: true,
    digest: review.digest,
    fields: [{id: "s1", mark: {kind: "typed", text: "Guest"}}],
    intent: true,
    previewDigest: review.previewDigest,
    requestId,
  });
  expect(signed.status()).toBe(200);
};

const uniqueEmail = (label: string): string =>
  `guest-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

test.describe("signing API (E1)", () => {
  // Drain mode is process-wide, so these cases must not interleave.
  test.describe.configure({mode: "serial"});

  test.afterEach(async ({playwright}) => {
    const request = await playwright.request.newContext();
    await post(request, "/signing/test/drain", {enabled: false});
    await request.dispose();
  });

  test("user can send a PDF, collect a signature and export the evidence", async ({playwright}) => {
    const request = await playwright.request.newContext();
    const owner = await ownerHeaders(request);
    const guestEmail = uniqueEmail("flow");
    const draft = await createDraft(request, owner, guestEmail);
    expect((await sendDraft(request, owner, draft)).status()).toBe(200);

    // A different owner cannot see the envelope.
    const otherToken = await signUpOrSignInBetterAuth(request, {
      email: TEST_USER.email,
      name: TEST_USER.name,
      password: TEST_USER.password,
    });
    const denied = await request.get(`${API_URL}/signing/${draft.id}/status`, {
      headers: {authorization: `Bearer ${otherToken}`},
    });
    expect(denied.status()).toBe(404);

    await guestSigns(request, await invitationFor(request, guestEmail), `e1-sign-${draft.id}`);

    const exported = await post(
      request,
      `/signing/${draft.id}/retrieve`,
      {kind: "evidence"},
      owner
    );
    expect(exported.status()).toBe(200);
    expect(exported.headers()["cache-control"]).toContain("no-store");
    const bundle = (await exported.json()) as {
      envelopeId: string;
      final: string;
      manifest: unknown;
    };
    expect(bundle.envelopeId).toBe(draft.id);
    expect(bundle.manifest).toBeTruthy();
    expect(Buffer.from(bundle.final, "base64").subarray(0, 5).toString()).toBe("%PDF-");

    // The other owner cannot export it either.
    const deniedExport = await post(
      request,
      `/signing/${draft.id}/retrieve`,
      {kind: "evidence"},
      {authorization: `Bearer ${otherToken}`}
    );
    expect(deniedExport.status()).toBe(404);
    await request.dispose();
  });

  test("worker restart keeps the same invitation and the envelope still completes", async ({
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const owner = await ownerHeaders(request);
    const guestEmail = uniqueEmail("restart");
    const draft = await createDraft(request, owner, guestEmail);
    expect((await sendDraft(request, owner, draft)).status()).toBe(200);
    const invitation = await invitationFor(request, guestEmail);

    expect((await post(request, "/signing/test/worker/restart", {})).status()).toBe(200);

    // The restart redelivers only what was not accepted: no second mail, no rotated link.
    const invitations = (await mailbox(request)).filter((m) => m.to === guestEmail && m.invitation);
    expect(invitations.map((m) => m.invitation)).toEqual([invitation]);
    await guestSigns(request, invitation, `e1-restart-${draft.id}`);
    const status = await request.get(`${API_URL}/signing/${draft.id}/status`, {headers: owner});
    expect(((await status.json()) as {data: {status: string}}).data.status).toBe("completed");
    await request.dispose();
  });

  test("mail secrets never appear in owner-visible responses", async ({playwright}) => {
    const request = await playwright.request.newContext();
    const owner = await ownerHeaders(request);
    const guestEmail = uniqueEmail("redact");
    const draft = await createDraft(request, owner, guestEmail);
    expect((await sendDraft(request, owner, draft)).status()).toBe(200);
    const invitation = await invitationFor(request, guestEmail);
    expect((await post(request, "/signing/challenge", {invitation})).status()).toBe(200);
    const code = [...(await mailbox(request))].reverse().find((m) => m.code)?.code;
    expect(code).toBeTruthy();

    const status = await request.get(`${API_URL}/signing/${draft.id}/status`, {headers: owner});
    const body = await status.text();
    expect(body).not.toContain(invitation);
    expect(body).not.toContain(String(code));
    const resent = await post(request, `/signing/${draft.id}/resend`, {participantId: "p1"}, owner);
    const resentBody = await resent.text();
    expect(resentBody).not.toContain(invitation);
    expect(resentBody).not.toContain(String(code));
    await request.dispose();
  });

  test("drain mode rejects new sends while existing envelopes finish and are retrievable", async ({
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const owner = await ownerHeaders(request);
    const activeEmail = uniqueEmail("drain-active");
    const active = await createDraft(request, owner, activeEmail);
    expect((await sendDraft(request, owner, active)).status()).toBe(200);
    const activeInvitation = await invitationFor(request, activeEmail);
    const pending = await createDraft(request, owner, uniqueEmail("drain-pending"));

    expect((await post(request, "/signing/test/drain", {enabled: true})).status()).toBe(200);

    expect((await post(request, "/signing/start", {}, owner)).status()).toBe(503);
    expect((await sendDraft(request, owner, pending)).status()).toBe(503);

    // The envelope sent before the switch finishes and its owner can still retrieve it.
    await guestSigns(request, activeInvitation, `e1-drain-${active.id}`);
    const status = await request.get(`${API_URL}/signing/${active.id}/status`, {headers: owner});
    expect(((await status.json()) as {data: {status: string}}).data.status).toBe("completed");
    const exported = await post(
      request,
      `/signing/${active.id}/retrieve`,
      {kind: "evidence"},
      owner
    );
    expect(exported.status()).toBe(200);

    // Leaving drain mode restores sending.
    expect((await post(request, "/signing/test/drain", {enabled: false})).status()).toBe(200);
    expect((await sendDraft(request, owner, pending)).status()).toBe(200);
    await request.dispose();
  });
});
