/**
 * E4: browser proof of the sender loop. Two recipients finish in reverse order while the sender
 * watches progress in Documents → Signing, then the sender downloads the copies and exports the
 * evidence. A separate sent request is resent and voided (the voided recipient can no longer
 * sign) and its PDF is re-uploaded as a fresh draft that carries no earlier decisions.
 *
 * Needs the example backend with SIGNING_ENABLED=true and the non-production mailbox endpoint
 * (see signing-api.spec.ts). Runs in the integrated roast, not the fast tier. Arranges state
 * through the API (drafts, sends, guest decisions) and acts through the sender UI; each test
 * creates its own envelope and recipients so the spec is retry-safe and independent.
 */
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {type APIRequestContext, type Download, expect, type Page, test} from "@playwright/test";
import type {SigningEvidenceExport} from "@terreno/api";
import {verifyExport} from "@terreno/api/signingVerifier";
import {SIGNING_TRUSTED_KEYS} from "./fixtures/signingKeys";
import {ADMIN_USER} from "./fixtures/testUsers";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {loginAs} from "./helpers/login";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
);

interface Mail {
  code?: string;
  invitation?: string;
  to: string;
}

interface Recipient {
  email: string;
  id: string;
  name?: string;
}

const uniqueEmail = (label: string): string =>
  `track-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

const ownerHeaders = async (request: APIRequestContext): Promise<Record<string, string>> => {
  const token = await signUpOrSignInBetterAuth(request, {
    email: ADMIN_USER.email,
    name: ADMIN_USER.name,
    password: ADMIN_USER.password,
  });
  return {authorization: `Bearer ${token}`};
};

const post = (
  request: APIRequestContext,
  path: string,
  data: unknown,
  headers?: Record<string, string>
) => request.post(`${API_URL}${path}`, {data, headers});

const mailbox = async (request: APIRequestContext): Promise<Mail[]> => {
  const res = await request.get(`${API_URL}/signing/test/mailbox`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as {data: Mail[]}).data;
};

const newest = async (
  request: APIRequestContext,
  email: string,
  field: "code" | "invitation"
): Promise<string> => {
  const found = [...(await mailbox(request))].reverse().find((m) => m.to === email && m[field]);
  expect(found?.[field]).toBeTruthy();
  return String(found?.[field]);
};

/** Sends one envelope with one signature spot per recipient; returns its id. */
const sendEnvelope = async (
  request: APIRequestContext,
  recipients: Recipient[]
): Promise<string> => {
  const owner = await ownerHeaders(request);
  const started = await post(request, "/signing/start", {}, owner);
  const id = ((await started.json()) as {data: {id: string}}).data.id;
  await request.put(`${API_URL}/signing/${id}/upload`, {
    data: MINIMAL_PDF,
    headers: {...owner, "content-type": "application/pdf"},
  });
  const prepared = await post(request, `/signing/${id}/prepare`, {revision: 0}, owner);
  const revision = ((await prepared.json()) as {data: {revision: number}}).data.revision;
  await post(
    request,
    `/signing/${id}/saveDraft`,
    {
      participants: recipients.map((r) => ({email: r.email, id: r.id, name: r.name ?? r.id})),
      revision,
      spots: recipients.map((r, index) => ({
        h: 0.05,
        id: `spot-${r.id}`,
        page: 0,
        participantId: r.id,
        type: "signature",
        w: 0.3,
        x: 0.1,
        y: 0.1 + index * 0.2,
      })),
    },
    owner
  );
  const draft = await request.get(`${API_URL}/signing/${id}/draft`, {headers: owner});
  const draftRevision = ((await draft.json()) as {data: {revision: number}}).data.revision;
  const sent = await post(request, `/signing/${id}/send`, {revision: draftRevision}, owner);
  expect(sent.status()).toBe(200);
  return id;
};

/** Verifies one recipient with a mailed code in their own cookie jar and returns the session. */
const verifyGuest = async (
  guest: APIRequestContext,
  request: APIRequestContext,
  email: string
): Promise<void> => {
  const invitation = await newest(request, email, "invitation");
  expect((await post(guest, "/signing/challenge", {invitation})).status()).toBe(200);
  const code = await newest(request, email, "code");
  expect((await post(guest, "/signing/verify", {code, invitation})).status()).toBe(200);
};

const guestSigns = async (
  guest: APIRequestContext,
  spotId: string,
  requestId: string
): Promise<void> => {
  const review = (
    (await (await post(guest, "/signing/review", {})).json()) as {
      data: {digest: string; previewDigest: string};
    }
  ).data;
  const signed = await post(guest, "/signing/sign", {
    acceptedDisclosure: true,
    digest: review.digest,
    fields: [{id: spotId, mark: {kind: "typed", text: "Guest"}}],
    intent: true,
    previewDigest: review.previewDigest,
    requestId,
  });
  expect(signed.status()).toBe(200);
};

const downloadedBytes = async (download: Download): Promise<Buffer> => {
  const path = await download.path();
  expect(path).toBeTruthy();
  return readFile(String(path));
};

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const openTracker = async (page: Page, envelopeId: string): Promise<void> => {
  await page.goto("/documents?section=signing");
  await page.getByTestId("signing-section").first().waitFor({state: "visible"});
  await page.getByTestId(`signing-open-button-${envelopeId}`).click();
  await page.getByTestId("signing-track").waitFor({state: "visible"});
};

test.describe("sender loop (E4)", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page, ADMIN_USER);
  });

  test("sender sees progress as recipients finish in reverse order, then retrieves everything", async ({
    page,
    playwright,
  }) => {
    // Logs in and loads the tracker twice against the dev bundler: more than the default budget.
    test.setTimeout(120_000);
    const request = await playwright.request.newContext();
    const ada = {email: uniqueEmail("ada"), id: "p1", name: "Ada Park"};
    const bo = {email: uniqueEmail("bo"), id: "p2", name: "Bo Chen"};
    const id = await sendEnvelope(request, [ada, bo]);
    const owner = await ownerHeaders(request);

    // Bo signs first.
    const boGuest = await playwright.request.newContext();
    await verifyGuest(boGuest, request, bo.email);
    await guestSigns(boGuest, "spot-p2", `e4-bo-${id}`);

    await openTracker(page, id);
    await expect(page.getByTestId("signing-recipient-p2-status")).toContainText(/signed/i);
    await expect(page.getByTestId("signing-recipient-p1-status")).toContainText(/pending/i);
    // Each row names its recipient so the sender can tell who is still pending.
    await expect(page.getByTestId("signing-recipient-p2")).toContainText("Bo Chen");
    await expect(page.getByTestId("signing-recipient-p1")).toContainText("Ada Park");
    // No premature download while a recipient is still pending.
    await expect(page.getByTestId("signing-download-final-button")).toHaveCount(0);
    await expect(page.getByTestId("signing-download-receipt-button")).toHaveCount(0);
    await expect(page.getByTestId("signing-export-button")).toHaveCount(0);

    // Ada signs last; the envelope completes.
    const adaGuest = await playwright.request.newContext();
    await verifyGuest(adaGuest, request, ada.email);
    await guestSigns(adaGuest, "spot-p1", `e4-ada-${id}`);
    await expect
      .poll(async () => {
        const res = await request.get(`${API_URL}/signing/${id}/status`, {headers: owner});
        return ((await res.json()) as {data: {status: string}}).data.status;
      })
      .toBe("completed");

    await openTracker(page, id);
    await expect(page.getByTestId("signing-recipient-p1-status")).toContainText(/signed/i);
    await expect(page.getByTestId("signing-recipient-p2-status")).toContainText(/signed/i);
    const download = page.waitForEvent("download");
    await page.getByTestId("signing-download-final-button").click();
    const finalDownload = await download;
    expect(finalDownload.suggestedFilename()).toMatch(/\.pdf$/);
    const downloadedFinal = await downloadedBytes(finalDownload);
    expect(downloadedFinal.subarray(0, 5).toString()).toBe("%PDF-");

    const exported = page.waitForEvent("download");
    await page.getByTestId("signing-export-button").click();
    const evidence = JSON.parse(
      (await downloadedBytes(await exported)).toString("utf8")
    ) as SigningEvidenceExport;
    // The downloaded file verifies offline against the pinned key, and stops verifying once the
    // final copy in it is replaced.
    expect(await verifyExport(evidence, SIGNING_TRUSTED_KEYS)).toEqual({ok: true});
    expect(
      (await verifyExport({...evidence, final: evidence.original}, SIGNING_TRUSTED_KEYS)).ok
    ).toBe(false);
    // The export belongs to this envelope, carries a sealed manifest and one sealed decision per
    // recipient, and its final PDF is the copy the sender downloaded.
    expect(evidence.envelopeId).toBe(id);
    expect(evidence.manifest.digest).toBeTruthy();
    expect(evidence.manifest.signature).toBeTruthy();
    expect(evidence.manifest.keyId).toBeTruthy();
    expect(evidence.decisions.map((d) => d.participantId).sort()).toEqual(["p1", "p2"]);
    for (const decision of evidence.decisions) {
      expect(decision.digest).toBeTruthy();
      expect(decision.signature).toBeTruthy();
      expect(decision.keyId).toBeTruthy();
    }
    expect([...evidence.manifest.decisionDigests].sort()).toEqual(
      evidence.decisions.map((d) => d.digest).sort()
    );
    const exportedFinal = Buffer.from(evidence.final, "base64");
    expect(exportedFinal.equals(downloadedFinal)).toBe(true);
    // The sealed manifest covers the final copy's digest.
    expect(Object.values(evidence.manifest.artifacts)).toContain(sha256(exportedFinal));

    // Every party gets identical final bytes.
    const bytes = async (client: APIRequestContext, headers?: Record<string, string>) => {
      // Owner and recipients use the same route; a recipient's session scopes it to this envelope.
      const res = await post(client, `/signing/${id}/retrieve`, {kind: "final"}, headers);
      expect(res.status()).toBe(200);
      return (await res.body()).toString("base64");
    };
    const senderCopy = await bytes(request, owner);
    expect(senderCopy.length).toBeGreaterThan(0);
    expect(senderCopy).toBe(downloadedFinal.toString("base64"));
    // Completed recipients keep access only through fresh verification.
    const adaReturning = await playwright.request.newContext();
    expect((await post(adaReturning, `/signing/${id}/retrieve`, {kind: "final"})).status()).toBe(
      401
    );
    await verifyGuest(adaReturning, request, ada.email);
    expect(await bytes(adaReturning)).toBe(senderCopy);
    // Bo signed first, before the final copy existed, and gets the same bytes.
    const boReturning = await playwright.request.newContext();
    await verifyGuest(boReturning, request, bo.email);
    expect(await bytes(boReturning)).toBe(senderCopy);
  });

  test("sender resends to a pending recipient and voids; voided recipients cannot sign", async ({
    page,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const ada = {email: uniqueEmail("void-ada"), id: "p1"};
    const bo = {email: uniqueEmail("void-bo"), id: "p2"};
    const id = await sendEnvelope(request, [ada, bo]);
    const before = (await mailbox(request)).filter((m) => m.to === bo.email && m.invitation).length;

    await openTracker(page, id);
    // Only pending recipients can be resent to.
    await page.getByTestId("signing-resend-p2-button").click();
    await expect
      .poll(
        async () => (await mailbox(request)).filter((m) => m.to === bo.email && m.invitation).length
      )
      .toBeGreaterThan(before);

    // Bo verifies, then the sender voids before Bo signs.
    const boGuest = await playwright.request.newContext();
    await verifyGuest(boGuest, request, bo.email);
    await page.getByTestId("signing-void-button").click();
    const confirm = page.getByTestId("signing-void-confirm-button");
    await confirm.waitFor({state: "visible"});
    await confirm.click();
    await expect(page.getByTestId("signing-track-status")).toContainText(/void/i);
    await expect(page.getByTestId("signing-resend-p2-button")).toHaveCount(0);
    await expect(page.getByTestId("signing-void-button")).toHaveCount(0);

    // Bo proved who he is, so he is told the request ended (409) rather than asked to verify again.
    const review = await post(boGuest, "/signing/review", {});
    expect(review.status()).toBe(409);
    const sign = await post(boGuest, "/signing/sign", {
      acceptedDisclosure: true,
      digest: "x",
      fields: [{id: "spot-p2", mark: {kind: "typed", text: "Bo"}}],
      intent: true,
      previewDigest: "x",
      requestId: `e4-void-${id}`,
    });
    expect(sign.status()).toBe(409);
  });

  test("sender re-uploads a voided request as a fresh draft with no prior decisions", async ({
    page,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const ada = {email: uniqueEmail("redo"), id: "p1"};
    const id = await sendEnvelope(request, [ada]);
    const owner = await ownerHeaders(request);
    expect((await post(request, `/signing/${id}/void`, {}, owner)).status()).toBe(200);

    await page.goto("/documents?section=signing");
    await page.getByTestId("signing-section").first().waitFor({state: "visible"});
    await expect(page.getByTestId(`signing-envelope-${id}`)).toContainText(/void/i);
    await page.getByTestId("signing-upload-input").setInputFiles({
      buffer: MINIMAL_PDF,
      mimeType: "application/pdf",
      name: "agreement.pdf",
    });
    await page.getByTestId("signing-placement").first().waitFor({state: "visible"});
    // A fresh draft: no recipients and no spots carried over from the voided request.
    await expect(page.getByTestId("signing-recipient-0-email-input")).toHaveCount(0);
    await expect(page.getByTestId("signing-spot-remove-button")).toHaveCount(0);
    await expect(page.getByTestId("signing-locked")).toHaveCount(0);
  });

  test("a failed delivery is shown with a resend action", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const ada = {email: uniqueEmail("fail"), id: "p1"};
    const id = await sendEnvelope(request, [ada]);
    await page.route(`**/signing/${id}/resend`, (route) =>
      route.fulfill({
        body: JSON.stringify({title: "The code could not be sent. Try again."}),
        contentType: "application/json",
        status: 502,
      })
    );
    await openTracker(page, id);
    await page.getByTestId("signing-resend-p1-button").click();
    await expect(page.getByTestId("signing-error").first()).toContainText(/could not be sent/i);
    // The recipient stays pending and can be retried.
    await expect(page.getByTestId("signing-recipient-p1-status")).toContainText(/pending/i);
    await expect(page.getByTestId("signing-resend-p1-button")).toBeVisible();
  });
});
