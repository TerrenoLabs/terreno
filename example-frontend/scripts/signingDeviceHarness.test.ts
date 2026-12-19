import {expect, test} from "bun:test";
import {buildDeviceCommand} from "./signingDeviceHarness";
import {DEVICE_DECLINE_SPOTS, DEVICE_SIGN_SPOTS} from "./signingDeviceSeed";

const mockBackend = (failure?: string) => {
  const requests: string[] = [];
  const recipients: string[] = [];
  const request = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === failure || path.endsWith("/sign-up/email")) {
      return new Response(null, {status: 409});
    }
    if (path.endsWith("/sign-in/email")) {
      return Response.json({data: {session: {token: "fixture-owner"}}});
    }
    const id = recipients.length + 1;
    if (path.endsWith("/mailbox")) {
      const to = recipients.at(-1);
      return Response.json({
        data:
          failure === "missing"
            ? []
            : [
                {invitation: "old", to},
                {invitation: `invite-${recipients.length}`, to},
                {invitation: "unrelated", to: "other"},
              ],
      });
    }
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer fixture-owner");
    if (path.endsWith("/upload")) {
      expect(init?.method).toBe("PUT");
      expect(headers.get("content-type")).toBe("application/pdf");
      expect(init?.body).toMatch(/^%PDF/);
    }
    if (path.endsWith("/saveDraft")) {
      const body = JSON.parse(String(init?.body));
      recipients.push(body.participants[0].email);
      expect(body.revision).toBe(4);
      expect(body.spots).toEqual(
        (id === 1 ? DEVICE_SIGN_SPOTS : DEVICE_DECLINE_SPOTS).map((spot) => ({
          ...spot,
          participantId: "p1",
        }))
      );
    }
    if (path.endsWith("/draft")) {
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
    }
    if (path.endsWith("/send")) {
      expect(JSON.parse(String(init?.body))).toEqual({revision: 5});
    }
    return Response.json({data: {id, revision: path.endsWith("/draft") ? 5 : 4}});
  };
  return {recipients, request, requests};
};

test("existing owner prepares two envelopes and prints only the latest matching invitations", async () => {
  const backend = mockBackend();
  const command = await buildDeviceCommand({
    env: {DEVICE_API_URL: "http://device", LINK_HOST: "links.test", MAESTRO_DEVICE: "emu"},
    request: backend.request,
  });
  expect(backend.requests).toEqual([
    "/api/auth/sign-up/email",
    "/api/auth/sign-in/email",
    "/auth/me",
    ...[1, 2].flatMap((id) => [
      "/signing/start",
      ...["upload", "prepare", "saveDraft", "draft", "send"].map(
        (action) => `/signing/${id}/${action}`
      ),
      "/signing/test/mailbox",
    ]),
  ]);
  const [sign, decline] = backend.recipients;
  expect(sign).toMatch(/^device-sign-.+@example.com$/);
  expect(decline).toBe(sign.replace("device-sign", "device-decline"));
  expect(command).toBe(
    `maestro --device emu test .maestro/flows/signing/device.yaml -e API_URL='http://device' -e DECLINE_EMAIL='${decline}' -e DECLINE_URL='https://links.test/sign#invite-2' -e EMAIL='${sign}' -e INVITATION_URL='https://links.test/sign#invite-1' -e LINK_BASE='https://links.test/sign' -e MAILBOX_URL='http://device/signing/test/mailbox' -e WRONG_CODE='000000'`
  );
});

for (const [failure, message] of [
  ["/api/auth/sign-in/email", "Owner sign-in failed (409)"],
  ["/signing/start", "/signing/start failed with 409"],
  ["/signing/test/mailbox", "Mailbox returned 409"],
  ["missing", "No invitation mailed"],
]) {
  test(`stops before printing a command on ${failure}`, async () => {
    await expect(
      buildDeviceCommand({env: {}, request: mockBackend(failure).request})
    ).rejects.toThrow(message);
  });
}
