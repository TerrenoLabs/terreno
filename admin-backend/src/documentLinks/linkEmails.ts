import {CODE_TTL_MINUTES} from "./linkSecrets";

export interface LinkMail {
  html?: string;
  subject: string;
  text: string;
  to: string;
}

// The mail never names the file or holds the note: a mailbox can be read by someone other than
// the recipient.
export const buildCodeMail = ({code, to}: {code: string; to: string}): LinkMail => ({
  subject: "Your verification code",
  text: `Your verification code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes. If you did not ask for it, you can ignore this email.`,
  to,
});
