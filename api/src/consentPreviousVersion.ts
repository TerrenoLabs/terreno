import {ConsentForm} from "./models/consentForm";
import {ConsentResponse} from "./models/consentResponse";
import type {ConsentFormDocument} from "./types/consentForm";

export interface ConsentPreviousVersion {
  agreed: boolean;
  checkboxes: Array<{label: string; required: boolean}>;
  content: Record<string, string>;
  defaultLocale: string;
  respondedAt: Date;
  version: number;
}

/**
 * For each form, the user's latest own (non-provisional) answer to an earlier version of the
 * same slug, keyed by form id. Forms with no such answer are absent from the map.
 */
export const findPreviousVersions = async ({
  forms,
  userId,
}: {
  forms: ConsentFormDocument[];
  userId: string;
}): Promise<Map<string, ConsentPreviousVersion>> => {
  const previousByFormId = new Map<string, ConsentPreviousVersion>();
  if (forms.length === 0) {
    return previousByFormId;
  }

  const responses = await ConsentResponse.find({provisional: {$ne: true}, userId});
  if (responses.length === 0) {
    return previousByFormId;
  }

  // Soft-deleted forms are included because an old version is usually retired or deleted.
  const answeredForms = await ConsentForm.find({
    _id: {$in: Array.from(new Set(responses.map((response) => response.consentFormId.toString())))},
    deleted: {$in: [true, false]},
  });
  const answeredFormById = new Map(answeredForms.map((form) => [form._id.toString(), form]));

  for (const form of forms) {
    let latest: {formVersion: number; response: (typeof responses)[number]} | undefined;
    for (const response of responses) {
      const oldForm = answeredFormById.get(response.consentFormId.toString());
      const answeredVersion = response.formVersionSnapshot;
      if (
        !oldForm ||
        answeredVersion === undefined ||
        oldForm.slug !== form.slug ||
        answeredVersion >= form.version ||
        (latest && response.agreedAt <= latest.response.agreedAt)
      ) {
        continue;
      }
      latest = {formVersion: answeredVersion, response};
    }
    if (!latest) {
      continue;
    }

    const {response} = latest;
    const oldForm = answeredFormById.get(response.consentFormId.toString()) as ConsentFormDocument;
    const content = Object.fromEntries(oldForm.content.entries());
    if (response.contentSnapshot !== undefined && response.contentSnapshot !== null) {
      // The snapshot was taken from the served locale, falling back to the default locale.
      const servedLocale = oldForm.content.has(response.locale)
        ? response.locale
        : oldForm.defaultLocale;
      content[servedLocale] = response.contentSnapshot;
    }
    previousByFormId.set(form._id.toString(), {
      agreed: response.agreed,
      checkboxes: oldForm.checkboxes.map((checkbox) => ({
        label: checkbox.label,
        required: Boolean(checkbox.required),
      })),
      content,
      defaultLocale: oldForm.defaultLocale,
      respondedAt: response.agreedAt,
      version: latest.formVersion,
    });
  }
  return previousByFormId;
};
