import {DateTime} from "luxon";

export interface DevOutboxMail {
  created: string;
  subject: string;
  text: string;
  to: string;
}

export interface DevOutbox {
  list: (args: {to?: string}) => DevOutboxMail[];
  record: (mail: {subject: string; text?: string; to: string | string[]}) => void;
}

const MAX_MAILS = 50;

/** In-memory ring of the newest mails, so e2e tests can read the code a recipient was sent. */
export const createDevOutbox = (): DevOutbox => {
  const mails: DevOutboxMail[] = [];
  return {
    list: ({to}) => {
      const wanted = to?.toLowerCase();
      return mails.filter((mail) => !wanted || mail.to.toLowerCase() === wanted);
    },
    record: (mail) => {
      const recipients = Array.isArray(mail.to) ? mail.to : [mail.to];
      for (const recipient of recipients) {
        mails.unshift({
          created: DateTime.now().toISO() ?? "",
          subject: mail.subject,
          text: mail.text ?? "",
          to: recipient,
        });
      }
      mails.length = Math.min(mails.length, MAX_MAILS);
    },
  };
};
