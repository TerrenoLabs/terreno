/**
 * E3: browser proof of the guest signing flow at /sign#<invitation> (no app account, no login
 * redirect, no consent gate). The invitation lives only in the URL fragment, which the page reads
 * and scrubs at once, so it never reaches a server path, a log line or a Referer header.
 *
 * Needs the example backend with SIGNING_ENABLED=true and the non-production mailbox endpoint
 * (see signing-api.spec.ts). Runs in the integrated roast, not the fast tier. Arranges state
 * through the API (owner token, drafts, mailed codes) and acts through the UI; every test
 * creates its own envelope and recipient so the spec is retry-safe and independent.
 */
import {type APIRequestContext, expect, type Page, test} from "@playwright/test";
import {ADMIN_USER} from "./fixtures/testUsers";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
// One Letter page with a solid blue rectangle, so a rendered page can be told from a blank one.
const PAGE_CONTENT = "0 0 1 rg 100 400 300 200 re f\n";
const MINIMAL_PDF = Buffer.from(
  [
    "%PDF-1.4",
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj",
    `4 0 obj<</Length ${PAGE_CONTENT.length}>>stream\n${PAGE_CONTENT}endstream endobj`,
    "trailer<</Root 1 0 R>>",
    "%%EOF",
    "",
  ].join("\n")
);
const MOBILE = {height: 800, width: 390};

interface Mail {
  code?: string;
  invitation?: string;
  to: string;
}

interface Spot {
  h: number;
  id: string;
  page: number;
  participantId: string;
  type: "signature" | "initials" | "date" | "text";
  w: number;
  x: number;
  y: number;
}

/** The mailed link: the invitation rides in the fragment, never the path or query. */
const signLink = (invitation: string): string => `/sign#${invitation}`;

const uniqueEmail = (label: string): string =>
  `guest-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

const spot = (id: string, participantId: string, type: Spot["type"], y: number): Spot => ({
  h: 0.05,
  id,
  page: 0,
  participantId,
  type,
  w: 0.3,
  x: 0.1,
  y,
});

const ownerHeaders = async (request: APIRequestContext): Promise<Record<string, string>> => {
  const token = await signUpOrSignInBetterAuth(request, {
    email: ADMIN_USER.email,
    name: ADMIN_USER.name,
    password: ADMIN_USER.password,
  });
  return {authorization: `Bearer ${token}`};
};

const mailbox = async (request: APIRequestContext): Promise<Mail[]> => {
  const res = await request.get(`${API_URL}/signing/test/mailbox`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as {data: Mail[]}).data;
};

const post = (
  request: APIRequestContext,
  path: string,
  data: unknown,
  headers?: Record<string, string>
) => request.post(`${API_URL}${path}`, {data, headers});

/** Sends an envelope to the given recipients, each with the given spots; returns each invitation. */
const sendEnvelope = async (
  request: APIRequestContext,
  recipients: {email: string; id: string; spots: Spot[]}[]
): Promise<{id: string; invitations: Record<string, string>}> => {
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
      participants: recipients.map((r) => ({email: r.email, id: r.id, name: r.id})),
      revision,
      spots: recipients.flatMap((r) => r.spots),
    },
    owner
  );
  const draft = await request.get(`${API_URL}/signing/${id}/draft`, {headers: owner});
  const draftRevision = ((await draft.json()) as {data: {revision: number}}).data.revision;
  const sent = await post(request, `/signing/${id}/send`, {revision: draftRevision}, owner);
  expect(sent.status()).toBe(200);
  const mail = await mailbox(request);
  const invitations: Record<string, string> = {};
  for (const r of recipients) {
    // Newest first: an earlier envelope to the same address must not be picked up.
    const found = [...mail].reverse().find((m) => m.to === r.email && m.invitation)?.invitation;
    expect(found).toBeTruthy();
    invitations[r.email] = String(found);
  }
  return {id, invitations};
};

const latestCode = async (request: APIRequestContext, email: string): Promise<string> => {
  const code = [...(await mailbox(request))].reverse().find((m) => m.to === email && m.code)?.code;
  expect(code).toBeTruthy();
  return String(code);
};

/** Opens the invitation and signs in with the mailed code, ending on the review screen. */
const openAndVerify = async (
  page: Page,
  request: APIRequestContext,
  invitation: string,
  email: string
): Promise<void> => {
  await page.goto(signLink(invitation));
  await page.getByTestId("sign-request-code-button").click();
  await page.getByTestId("sign-code-input").waitFor({state: "visible"});
  await page.getByTestId("sign-code-input").fill(await latestCode(request, email));
  await page.getByTestId("sign-verify-button").click();
  await page.getByTestId("review-root").waitFor({state: "visible"});
};

const typeSignature = async (page: Page, spotId: string, text: string): Promise<void> => {
  await page.getByTestId(`review-spot-${spotId}`).getByRole("textbox").first().fill(text);
};

test.describe("guest signing (E3)", () => {
  test.use({viewport: MOBILE});

  test("recipient is never redirected to login or the consent gate", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("public");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    await page.goto(signLink(invitations[email]));
    await page.getByTestId("sign-request-code-button").waitFor({state: "visible"});
    expect(new URL(page.url()).pathname).toBe("/sign");
    await expect(page.getByTestId("login-screen")).toHaveCount(0);
    await expect(page.getByTestId("consent-form-footer")).toHaveCount(0);
  });

  test("a wrong code is rejected and the recipient stays out", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("wrong");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    await page.goto(signLink(invitations[email]));
    await page.getByTestId("sign-request-code-button").click();
    await page.getByTestId("sign-code-input").fill("000000");
    await page.getByTestId("sign-verify-button").click();
    await expect(page.getByTestId("sign-code-error")).toBeVisible();
    await expect(page.getByTestId("review-root")).toHaveCount(0);
  });

  test("an unknown link shows the expired screen with recovery, revealing nothing", async ({
    page,
  }) => {
    await page.goto(signLink("not-a-real-invitation"));
    await page.getByTestId("sign-expired-root").waitFor({state: "visible"});
    await expect(page.getByTestId("sign-recover-button")).toBeVisible();
    await expect(page.getByTestId("review-root")).toHaveCount(0);
  });

  test("recipient signs every field type on their own spots and keeps the copy", async ({
    page,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const ada = uniqueEmail("ada");
    const bo = uniqueEmail("bo");
    const {invitations} = await sendEnvelope(request, [
      {
        email: ada,
        id: "p1",
        spots: [
          spot("a-sig", "p1", "signature", 0.1),
          spot("a-ini", "p1", "initials", 0.2),
          spot("a-date", "p1", "date", 0.3),
          spot("a-text", "p1", "text", 0.4),
        ],
      },
      {email: bo, id: "p2", spots: [spot("b-sig", "p2", "signature", 0.6)]},
    ]);
    await openAndVerify(page, request, invitations[ada], ada);
    // Only this recipient's spots appear.
    await expect(page.getByTestId("review-spot-b-sig")).toHaveCount(0);
    for (const id of ["a-sig", "a-ini", "a-date", "a-text"]) {
      await expect(page.getByTestId(`review-spot-${id}`)).toBeVisible();
    }

    // Finish is blocked while any spot is unsigned.
    await page.getByTestId("review-disclosure-checkbox").click();
    await page.getByTestId("review-finish-button").click();
    await expect(page.getByTestId("review-unsigned-error")).toBeVisible();

    // Clear and redraw: a cleared signature returns to unsigned.
    await typeSignature(page, "a-sig", "Ada Lovelace");
    await expect(page.getByTestId("review-preview-mark-a-sig")).toContainText("Ada Lovelace");
    await page.getByTestId("review-spot-a-sig-clear-button").click();
    await expect(page.getByTestId("review-preview-mark-a-sig")).toHaveCount(0);
    await typeSignature(page, "a-sig", "Ada L");
    await typeSignature(page, "a-ini", "AL");
    await page.getByTestId("review-spot-a-text-input").fill("CEO");
    await page.getByTestId("review-spot-a-date-input").fill("2026-12-18");

    // The preview shows exactly what will be stamped.
    await expect(page.getByTestId("review-preview-mark-a-sig")).toContainText("Ada L");
    await expect(page.getByTestId("review-preview-mark-a-text")).toContainText("CEO");

    // A double click on Finish submits once and lands on the done screen.
    await page.getByTestId("review-finish-button").dblclick();
    await page.getByTestId("sign-done-root").waitFor({state: "visible"});
    // Bo has not signed: the copy is pending, not final.
    await expect(page.getByTestId("sign-pending-copy")).toBeVisible();
  });

  test("recipient sees the document pages behind their fields", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("pages");
    const {id, invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);

    // A caller with no verified session is refused the page.
    const anonymous = await playwright.request.newContext();
    const refused = await post(anonymous, `/signing/${id}/retrieve`, {page: 0});
    expect(refused.status()).toBe(404);

    const pageResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/signing/${id}/retrieve`) && res.request().method() === "POST"
    );
    await openAndVerify(page, request, invitations[email], email);
    const served = await pageResponse;
    expect(served.status()).toBe(200);
    expect(served.headers()["content-type"]).toContain("image/png");
    expect(served.headers()["cache-control"]).toContain("no-store");

    // The page is on screen at a readable size and in the document's own shape.
    const image = page.getByTestId("review-page-image-0");
    await expect(image).toBeVisible();
    await expect(page.getByTestId("review-page-error-0")).toHaveCount(0);
    const frame = await page.getByTestId("review-page-frame-0").boundingBox();
    expect(frame).not.toBeNull();
    const {height, width, x, y} = frame as NonNullable<typeof frame>;
    expect(width).toBeGreaterThan(250);
    expect(height).toBeGreaterThan(320);
    expect(width / height).toBeCloseTo(612 / 792, 1);

    // The pixels are the document's: the fixture's blue rectangle covers about a fifth of it.
    const inked = await image.locator("img").evaluate(async (node) => {
      const img = node as HTMLImageElement;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const context = canvas.getContext("2d") as CanvasRenderingContext2D;
      context.drawImage(img, 0, 0);
      const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
      let blue = 0;
      for (let offset = 0; offset < data.length; offset += 4) {
        if (data[offset] < 80 && data[offset + 2] > 180) {
          blue += 1;
        }
      }
      return {blue, height: img.naturalHeight, width: img.naturalWidth};
    });
    expect({height: inked.height, width: inked.width}).toEqual({height: 792, width: 612});
    expect(inked.blue).toBeGreaterThan(40_000);

    // The spot sits on the page where the sender placed it (10% in, 10% down, 30% wide).
    const placed = await page.getByTestId("review-placeholder-s1").boundingBox();
    expect(placed).not.toBeNull();
    const box = placed as NonNullable<typeof placed>;
    expect((box.x - x) / width).toBeCloseTo(0.1, 1);
    expect((box.y - y) / height).toBeCloseTo(0.1, 1);
    expect(box.width / width).toBeCloseTo(0.3, 1);

    // Zoomed in, the page grows and the spot keeps its place on it.
    await page.getByTestId("review-zoom-in").click();
    await expect(page.getByTestId("review-zoom-value")).toHaveText("125%");
    const zoomed = await page.getByTestId("review-page-frame-0").boundingBox();
    const zoomedSpot = await page.getByTestId("review-placeholder-s1").boundingBox();
    expect(zoomed?.width ?? 0).toBeGreaterThan(width);
    expect(((zoomedSpot?.x ?? 0) - (zoomed?.x ?? 0)) / (zoomed?.width ?? 1)).toBeCloseTo(0.1, 1);
    expect(((zoomedSpot?.y ?? 0) - (zoomed?.y ?? 0)) / (zoomed?.height ?? 1)).toBeCloseTo(0.1, 1);

    // The typed mark is previewed at the spot, over the document.
    await typeSignature(page, "s1", "Ada Lovelace");
    const mark = page.getByTestId("review-preview-mark-s1");
    await expect(mark).toContainText("Ada Lovelace");
    const markBox = await mark.boundingBox();
    expect(((markBox?.y ?? 0) - (zoomed?.y ?? 0)) / (zoomed?.height ?? 1)).toBeCloseTo(0.1, 1);
  });

  test("the last signer downloads the final copy", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("final");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    await openAndVerify(page, request, invitations[email], email);
    await typeSignature(page, "s1", "Guest Signer");
    await page.getByTestId("review-disclosure-checkbox").click();
    await page.getByTestId("review-finish-button").click();
    await page.getByTestId("sign-done-root").waitFor({state: "visible"});
    const download = page.waitForEvent("download");
    await page.getByTestId("sign-download-button").click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.pdf$/);
  });

  test("an expired session recovers through a fresh emailed link", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("expired");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    await openAndVerify(page, request, invitations[email], email);
    await typeSignature(page, "s1", "Guest Signer");
    // The session cookie is dropped, as when it times out mid-review.
    await page.context().clearCookies();
    await page.getByTestId("review-disclosure-checkbox").click();
    await page.getByTestId("review-finish-button").click();
    await page.getByTestId("sign-expired-root").waitFor({state: "visible"});
    const before = (await mailbox(request)).filter((m) => m.to === email && m.invitation).length;
    await page.getByTestId("sign-recover-button").click();
    await expect(page.getByTestId("sign-recover-sent")).toBeVisible();
    await expect
      .poll(
        async () => (await mailbox(request)).filter((m) => m.to === email && m.invitation).length
      )
      .toBeGreaterThan(before);
  });

  test("recipient declines and the envelope closes", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("decline");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    await openAndVerify(page, request, invitations[email], email);
    await page.getByTestId("review-decline-button").click();
    await page.getByTestId("review-decline-confirm-button").click();
    await page.getByTestId("sign-declined-root").waitFor({state: "visible"});
  });

  test("the invitation is scrubbed from the fragment and never sent to a server", async ({
    page,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("fragment");
    const {invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    const invitation = invitations[email];
    const leaks: string[] = [];
    page.on("request", (req) => {
      const referer = req.headers().referer ?? "";
      if (req.url().includes(invitation) || referer.includes(invitation)) {
        leaks.push(req.url());
      }
    });
    await openAndVerify(page, request, invitation, email);
    // Scrubbed on entry: neither the address bar nor history keeps the secret.
    const url = new URL(page.url());
    expect(url.hash).toBe("");
    expect(url.pathname).toBe("/sign");
    expect(page.url()).not.toContain(invitation);
    // Reloading the scrubbed URL does not bring the review back without the link.
    await page.reload();
    await expect(page.getByTestId("review-root")).toHaveCount(0);
    expect(leaks).toEqual([]);
  });

  test("a tab is sent back to verification after another recipient takes over the shared cookie", async ({
    browser,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const ada = uniqueEmail("tab-a");
    const bo = uniqueEmail("tab-b");
    const {invitations} = await sendEnvelope(request, [
      {email: ada, id: "p1", spots: [spot("a-sig", "p1", "signature", 0.1)]},
      {email: bo, id: "p2", spots: [spot("b-sig", "p2", "signature", 0.5)]},
    ]);
    // One browser, two tabs: both tabs share one cookie jar.
    const context = await browser.newContext({viewport: MOBILE});
    const first = await context.newPage();
    const second = await context.newPage();
    await openAndVerify(first, request, invitations[ada], ada);
    await typeSignature(first, "a-sig", "Ada");
    await first.getByTestId("review-disclosure-checkbox").click();

    // Bo verifies in the second tab, replacing Ada's session cookie.
    await openAndVerify(second, request, invitations[bo], bo);
    await expect(second.getByTestId("review-spot-a-sig")).toHaveCount(0);

    // Ada's stale tab cannot write as Bo: it is asked to verify again.
    await first.getByTestId("review-finish-button").click();
    await expect(
      first.getByTestId("sign-expired-root").or(first.getByTestId("sign-request-code-button"))
    ).toBeVisible();
    await expect(first.getByTestId("sign-done-root")).toHaveCount(0);

    // Bo's tab still signs as Bo, and Ada's mark never landed, so the copy is still pending.
    await typeSignature(second, "b-sig", "Bo");
    await second.getByTestId("review-disclosure-checkbox").click();
    await second.getByTestId("review-finish-button").click();
    await second.getByTestId("sign-done-root").waitFor({state: "visible"});
    await expect(second.getByTestId("sign-pending-copy")).toBeVisible();
    await context.close();
  });

  test("a tab for one envelope is rejected after the cookie moves to another envelope", async ({
    browser,
    playwright,
  }) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("two-env");
    const one = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("one-sig", "p1", "signature", 0.1)]},
    ]);
    const two = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("two-sig", "p1", "signature", 0.1)]},
    ]);
    const context = await browser.newContext({viewport: MOBILE});
    const first = await context.newPage();
    const second = await context.newPage();
    await openAndVerify(first, request, one.invitations[email], email);
    await openAndVerify(second, request, two.invitations[email], email);
    // The second tab shows only its own envelope's spot.
    await expect(second.getByTestId("review-spot-one-sig")).toHaveCount(0);
    await expect(second.getByTestId("review-spot-two-sig")).toBeVisible();

    await typeSignature(first, "one-sig", "Same Person");
    await first.getByTestId("review-disclosure-checkbox").click();
    await first.getByTestId("review-finish-button").click();
    await expect(
      first.getByTestId("sign-expired-root").or(first.getByTestId("sign-request-code-button"))
    ).toBeVisible();
    await expect(first.getByTestId("sign-done-root")).toHaveCount(0);
    await context.close();
  });

  test("a renewed link revokes the old session and the old link", async ({page, playwright}) => {
    const request = await playwright.request.newContext();
    const email = uniqueEmail("renew");
    const {id, invitations} = await sendEnvelope(request, [
      {email, id: "p1", spots: [spot("s1", "p1", "signature", 0.1)]},
    ]);
    const oldInvitation = invitations[email];
    await openAndVerify(page, request, oldInvitation, email);
    await typeSignature(page, "s1", "Guest Signer");

    // The sender resends: the link is rotated and earlier sessions end.
    const owner = await ownerHeaders(request);
    const resent = await post(request, `/signing/${id}/resend`, {participantId: "p1"}, owner);
    expect(resent.status()).toBe(200);
    let renewed = "";
    await expect
      .poll(async () => {
        const found = [...(await mailbox(request))]
          .reverse()
          .find((m) => m.to === email && m.invitation && m.invitation !== oldInvitation);
        renewed = found?.invitation ?? "";
        return renewed;
      })
      .not.toBe("");

    // The open tab can no longer sign on the revoked session.
    await page.getByTestId("review-disclosure-checkbox").click();
    await page.getByTestId("review-finish-button").click();
    await expect(
      page.getByTestId("sign-expired-root").or(page.getByTestId("sign-request-code-button"))
    ).toBeVisible();
    await expect(page.getByTestId("sign-done-root")).toHaveCount(0);

    // The old link is dead; asking for a code on it does not get the recipient back in.
    await page.goto(signLink(oldInvitation));
    await expect(
      page.getByTestId("sign-expired-root").or(page.getByTestId("sign-request-code-button"))
    ).toBeVisible();
    if (await page.getByTestId("sign-request-code-button").isVisible()) {
      await page.getByTestId("sign-request-code-button").click();
      await page.getByTestId("sign-expired-root").waitFor({state: "visible"});
    }
    await expect(page.getByTestId("review-root")).toHaveCount(0);

    // The renewed link verifies and signs.
    await openAndVerify(page, request, renewed, email);
    await typeSignature(page, "s1", "Guest Signer");
    await page.getByTestId("review-disclosure-checkbox").click();
    await page.getByTestId("review-finish-button").click();
    await page.getByTestId("sign-done-root").waitFor({state: "visible"});
  });
});
