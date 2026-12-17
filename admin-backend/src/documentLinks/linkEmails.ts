import {DateTime} from "luxon";

import {CODE_TTL_MINUTES} from "./linkSecrets";

export interface LinkMail {
  html?: string;
  subject: string;
  text: string;
  to: string;
}

export interface LinkTemplateData {
  appName: string;
  code?: string;
  expiresAt: Date;
  senderName: string;
  url?: string;
}

export type LinkTemplate = (data: LinkTemplateData) => Omit<LinkMail, "to">;

export interface LinkTemplates {
  code?: LinkTemplate;
  requestLink?: LinkTemplate;
  shareLink?: LinkTemplate;
}

export const DEFAULT_APP_NAME = "Terreno";

const expiryText = (expiresAt: Date): string =>
  DateTime.fromJSDate(expiresAt).toUTC().toFormat("LLL d, yyyy 'at' HH:mm 'UTC'");

const senderText = (senderName: string): string => senderName || "Someone";

// None of the defaults name the file or hold the note: a mailbox can be read by someone other
// than the recipient.
const defaultShareLink: LinkTemplate = ({appName, expiresAt, senderName, url}) => ({
  subject: `${senderText(senderName)} shared a file with you on ${appName}`,
  text: `${senderText(senderName)} shared a file with you on ${appName}. Open it here: ${url}\n\nYou will be asked to confirm your email with a code. The link expires ${expiryText(expiresAt)}.`,
});

const defaultRequestLink: LinkTemplate = ({appName, expiresAt, senderName, url}) => ({
  subject: `${senderText(senderName)} asked you for files on ${appName}`,
  text: `${senderText(senderName)} asked you to send files on ${appName}. Upload them here: ${url}\n\nYou will be asked to confirm your email with a code. The link expires ${expiryText(expiresAt)}.`,
});

const defaultCode: LinkTemplate = ({code}) => ({
  subject: "Your verification code",
  text: `Your verification code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes. If you did not ask for it, you can ignore this email.`,
});

export const buildCodeMail = ({
  appName = DEFAULT_APP_NAME,
  code,
  expiresAt,
  senderName = "",
  templates,
  to,
}: {
  appName?: string;
  code: string;
  expiresAt: Date;
  senderName?: string;
  templates?: LinkTemplates;
  to: string;
}): LinkMail => ({
  ...(templates?.code ?? defaultCode)({appName, code, expiresAt, senderName}),
  to,
});

export const buildLinkMail = ({
  appName = DEFAULT_APP_NAME,
  expiresAt,
  kind,
  senderName,
  templates,
  to,
  url,
}: {
  appName?: string;
  expiresAt: Date;
  kind: "share" | "request";
  senderName: string;
  templates?: LinkTemplates;
  to: string;
  url: string;
}): LinkMail => {
  const template =
    kind === "share"
      ? (templates?.shareLink ?? defaultShareLink)
      : (templates?.requestLink ?? defaultRequestLink);
  return {...template({appName, expiresAt, senderName, url}), to};
};
