/**
 * Enumerates the users who still owe an answer to a new consent form version, in batches,
 * so a publish event can notify them without loading the whole user base at once.
 */

import type {TerrenoUserModel, User} from "./auth";
import type {ResolveConsentForms} from "./consentStatus";
import {logger} from "./logger";
import {ConsentForm} from "./models/consentForm";
import {ConsentResponse} from "./models/consentResponse";
import type {ConsentFormDocument} from "./types/consentForm";

const DEFAULT_BATCH_SIZE = 500;
// Resolver calls for one page run in parallel, so a slow per-user lookup does not serialize a publish.
const RESOLVE_CONCURRENCY = 16;

export interface ConsentAudienceUser {
  userId: string;
  email?: string;
  name?: string;
  /** Version of the slug the user last answered themselves (agreed or declined), or null. */
  lastRespondedVersion: number | null;
  lastRespondedAt: Date | null;
}

export interface ListConsentAudienceOptions {
  form: ConsentFormDocument;
  userModel: TerrenoUserModel;
  resolveConsentForms?: ResolveConsentForms;
  batchSize?: number;
  /** Skip users up to and including this id, so a resumed dispatch continues where it stopped. */
  afterUserId?: string;
}

const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> => {
  const results: R[] = Array.from({length: items.length});
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  return results;
};

interface LastAnswer {
  version: number | null;
  respondedAt: Date;
}

/** Version of the form the user answered, from the response snapshot or the form it points at. */
const versionOfResponse = (
  snapshot: number | undefined | null,
  formVersions: Map<string, number>,
  formId: string
): number | null => snapshot ?? formVersions.get(formId) ?? null;

/**
 * Loads the own (non-provisional) answers of one page of users across every version of the
 * slug. Returns the users who already answered this exact form, and each user's latest answer.
 */
const loadAnswers = async ({
  form,
  userIds,
  slugForms,
}: {
  form: ConsentFormDocument;
  userIds: string[];
  slugForms: Map<string, number>;
}): Promise<{answered: Set<string>; latest: Map<string, LastAnswer>}> => {
  const responses = await ConsentResponse.find({
    consentFormId: {$in: [...slugForms.keys()]},
    provisional: {$ne: true},
    userId: {$in: userIds},
  }).sort({agreedAt: -1});

  const answered = new Set<string>();
  const latest = new Map<string, LastAnswer>();
  const formId = form._id.toString();
  for (const response of responses) {
    const userId = response.userId.toString();
    const responseFormId = response.consentFormId.toString();
    // Same test as the consent gate: this document and exactly this version.
    if (responseFormId === formId && response.formVersionSnapshot === form.version) {
      answered.add(userId);
    }
    // Responses arrive newest first, so the first one seen per user is the latest.
    if (!latest.has(userId)) {
      latest.set(userId, {
        respondedAt: response.agreedAt,
        version: versionOfResponse(response.formVersionSnapshot, slugForms, responseFormId),
      });
    }
  }
  return {answered, latest};
};

/**
 * Yields batches of users who should hear about `form`: not disabled or deleted, the resolver
 * still includes the form for them, and they have no own answer to this version. Provisional
 * signatures belong to someone else, so they neither exclude a user nor count as their answer.
 * Logs counts only, never emails.
 */
export async function* listConsentAudience({
  form,
  userModel,
  resolveConsentForms,
  batchSize = DEFAULT_BATCH_SIZE,
  afterUserId,
}: ListConsentAudienceOptions): AsyncGenerator<ConsentAudienceUser[]> {
  // Soft-deleted versions still carry answers the user gave, so include them.
  const slugFormDocs = await ConsentForm.find({
    deleted: {$in: [true, false]},
    slug: form.slug,
  });
  const slugForms = new Map<string, number>(
    slugFormDocs.map((doc) => [doc._id.toString(), doc.version])
  );
  slugForms.set(form._id.toString(), form.version);

  // The gate hands the resolver every active form in order, so the audience does the same.
  const activeForms = resolveConsentForms
    ? await ConsentForm.find({active: true}).sort({order: 1})
    : [];

  let afterId: unknown = afterUserId;
  let batch: ConsentAudienceUser[] = [];
  let scanned = 0;
  let yielded = 0;
  let batchCount = 0;

  while (true) {
    const query: Record<string, unknown> = {
      deleted: {$ne: true},
      disabled: {$ne: true},
    };
    if (afterId) {
      query._id = {$gt: afterId};
    }
    const page = await userModel.find(query).sort({_id: 1}).limit(batchSize);
    if (page.length === 0) {
      break;
    }
    afterId = page[page.length - 1]._id;
    scanned += page.length;

    const {answered, latest} = await loadAnswers({
      form,
      slugForms,
      userIds: page.map((user) => user._id.toString()),
    });

    const unanswered = page.filter((user) => !answered.has(user._id.toString()));
    const isOwed = await mapWithConcurrency(unanswered, RESOLVE_CONCURRENCY, async (user) => {
      if (!resolveConsentForms) {
        return true;
      }
      const resolved = await resolveConsentForms(user as unknown as User, activeForms);
      return resolved.some((resolvedForm) => resolvedForm._id.toString() === form._id.toString());
    });

    for (const [pageIndex, user] of unanswered.entries()) {
      if (!isOwed[pageIndex]) {
        continue;
      }
      const userId = user._id.toString();
      const last = latest.get(userId);
      batch.push({
        email: user.email,
        lastRespondedAt: last?.respondedAt ?? null,
        lastRespondedVersion: last?.version ?? null,
        name: (user as {name?: string}).name,
        userId,
      });
      if (batch.length >= batchSize) {
        yielded += batch.length;
        batchCount += 1;
        yield batch;
        batch = [];
      }
    }

    if (page.length < batchSize) {
      break;
    }
  }

  if (batch.length > 0) {
    yielded += batch.length;
    batchCount += 1;
    yield batch;
  }
  logger.info(
    `Consent audience for form ${form._id.toString()} v${form.version}: scanned ${scanned} users, ${yielded} in audience, ${batchCount} batches`
  );
}
