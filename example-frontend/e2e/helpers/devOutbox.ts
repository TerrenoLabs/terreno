import type {APIRequestContext} from "@playwright/test";
import {getAdminToken} from "./adminAuth";

const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";

interface OutboxMail {
  created: string;
  subject: string;
  text: string;
  to: string;
}

/** Mail the dev outbox holds for an address, newest first. */
export const outboxFor = async (
  request: APIRequestContext,
  email: string
): Promise<OutboxMail[]> => {
  const adminToken = await getAdminToken(request);
  const response = await request.get(
    `${API_URL}/comms/dev/outbox?to=${encodeURIComponent(email)}`,
    {
      headers: {Authorization: `Bearer ${adminToken}`},
    }
  );
  const body = await response.json();
  return (Array.isArray(body) ? body : (body.data ?? [])) as OutboxMail[];
};

/** The 6 digits in the newest mail sent to `email`. */
export const latestCode = async (request: APIRequestContext, email: string): Promise<string> => {
  const mails = await outboxFor(request, email);
  const code = mails[0]?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) {
    throw new Error(`No code in the dev outbox for ${email}`);
  }
  return code;
};
