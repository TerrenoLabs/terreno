/**
 * E5 harness: prepares the guest-signing envelopes through the example backend's API, reads the
 * invitations from the test-only mailbox, and prints the `maestro` command for
 * `.maestro/flows/signing/device.yaml` with every `-e` value filled in.
 *
 *   SIGNING_ENABLED=true SIGNING_TEST_ROUTES=true bun run backend:dev   # non-production backend
 *   bun run signing:device-harness                    # prints the maestro command
 *
 * Environment: BACKEND_URL (harness to backend, default http://localhost:4000), DEVICE_API_URL
 * (backend as the device sees it, default BACKEND_URL; for an emulator run
 * `adb reverse tcp:4000 tcp:4000`), LINK_HOST (default app.terreno.example, the host in
 * app.json), MAESTRO_DEVICE (optional serial). Nothing is written to disk and no secret is
 * committed: invitations exist only in the printed command.
 */
import {DEVICE_DECLINE_SPOTS, DEVICE_SIGN_SPOTS, type DeviceSeedSpot} from "./signingDeviceSeed";

const OWNER = {
  email: "e2e-admin@terreno.dev",
  name: "E2E Admin User",
  password: "AdminPassword123!",
};
const WRONG_CODE = "000000";
const MINIMAL_PDF =
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

interface Mail {
  invitation?: string;
  to: string;
}

const readToken = (body: unknown): string => {
  const b = body as {data?: {session?: {token?: string}; token?: string}} & {
    session?: {token?: string};
    token?: string;
  };
  return b.data?.session?.token ?? b.session?.token ?? b.data?.token ?? b.token ?? "";
};

interface HarnessOptions {
  env: Record<string, string | undefined>;
  request: (url: string, init?: RequestInit) => Promise<Response>;
}

export const buildDeviceCommand = async ({env, request}: HarnessOptions): Promise<string> => {
  const BACKEND_URL = env.BACKEND_URL ?? "http://localhost:4000";
  const DEVICE_API_URL = env.DEVICE_API_URL ?? BACKEND_URL;
  const LINK_HOST = env.LINK_HOST ?? "app.terreno.example";
  const FRONTEND_ORIGIN = env.FRONTEND_URL ?? "http://localhost:8082";
  const ownerToken = async (): Promise<string> => {
    const headers = {"content-type": "application/json", origin: FRONTEND_ORIGIN};
    let res = await request(`${BACKEND_URL}/api/auth/sign-up/email`, {
      body: JSON.stringify(OWNER),
      headers,
      method: "POST",
    });
    if (!res.ok) {
      res = await request(`${BACKEND_URL}/api/auth/sign-in/email`, {
        body: JSON.stringify({email: OWNER.email, password: OWNER.password}),
        headers,
        method: "POST",
      });
    }
    const token = res.ok ? readToken(await res.json()) : "";
    if (!token) {
      throw new Error(`Owner sign-in failed (${res.status}); is the backend running?`);
    }
    // Creates the Mongoose user row owner-scoped routes need.
    await request(`${BACKEND_URL}/auth/me`, {
      headers: {authorization: `Bearer ${token}`, ...headers},
    });
    return token;
  };

  const call = async (
    path: string,
    token: string,
    init: {body?: string; contentType?: string; method?: string} = {}
  ): Promise<{data: Record<string, unknown>}> => {
    const res = await request(`${BACKEND_URL}${path}`, {
      body: init.body ?? (init.method === "GET" ? undefined : "{}"),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": init.contentType ?? "application/json",
      },
      method: init.method ?? "POST",
    });
    if (!res.ok) {
      throw new Error(
        `${path} failed with ${res.status}. Are SIGNING_ENABLED=true and SIGNING_TEST_ROUTES=true set?`
      );
    }
    return (await res.json()) as {data: Record<string, unknown>};
  };

  const mailbox = async (): Promise<Mail[]> => {
    const res = await request(`${BACKEND_URL}/signing/test/mailbox`);
    if (!res.ok) {
      throw new Error(`Mailbox returned ${res.status}; the backend must be non-production.`);
    }
    return ((await res.json()) as {data: Mail[]}).data;
  };

  /** Sends one single-recipient envelope with the given spots and returns the mailed invitation. */
  const sendEnvelope = async (
    token: string,
    email: string,
    spots: DeviceSeedSpot[]
  ): Promise<string> => {
    const id = String((await call("/signing/start", token)).data.id);
    await call(`/signing/${id}/upload`, token, {
      body: MINIMAL_PDF,
      contentType: "application/pdf",
      method: "PUT",
    });
    const prepared = await call(`/signing/${id}/prepare`, token, {body: '{"revision":0}'});
    await call(`/signing/${id}/saveDraft`, token, {
      body: JSON.stringify({
        participants: [{email, id: "p1", name: "p1"}],
        revision: prepared.data.revision,
        spots: spots.map((spot) => ({...spot, participantId: "p1"})),
      }),
    });
    const draft = await call(`/signing/${id}/draft`, token, {method: "GET"});
    await call(`/signing/${id}/send`, token, {
      body: JSON.stringify({revision: draft.data.revision}),
    });
    const invitation = [...(await mailbox())]
      .reverse()
      .find((m) => m.to === email && m.invitation)?.invitation;
    if (!invitation) {
      throw new Error(`No invitation mailed to ${email}`);
    }
    return invitation;
  };

  const token = await ownerToken();
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `device-sign-${stamp}@example.com`;
  const declineEmail = `device-decline-${stamp}@example.com`;
  const invitation = await sendEnvelope(token, email, DEVICE_SIGN_SPOTS);
  const declineInvitation = await sendEnvelope(token, declineEmail, DEVICE_DECLINE_SPOTS);
  const linkBase = `https://${LINK_HOST}/sign`;
  const values: Record<string, string> = {
    API_URL: DEVICE_API_URL,
    DECLINE_EMAIL: declineEmail,
    DECLINE_URL: `${linkBase}#${declineInvitation}`,
    EMAIL: email,
    INVITATION_URL: `${linkBase}#${invitation}`,
    LINK_BASE: linkBase,
    MAILBOX_URL: `${DEVICE_API_URL}/signing/test/mailbox`,
    WRONG_CODE,
  };
  const device = env.MAESTRO_DEVICE ? ` --device ${env.MAESTRO_DEVICE}` : "";
  const flags = Object.entries(values)
    .map(([key, value]) => `-e ${key}='${value}'`)
    .join(" ");
  return `maestro${device} test .maestro/flows/signing/device.yaml ${flags}`;
};

if (import.meta.main) {
  try {
    console.info(await buildDeviceCommand({env: process.env, request: fetch}));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
