import {evaluateFlag, FeatureFlag, type SegmentFunction} from "@terreno/feature-flags";

import {exampleFeatureFlagSegments} from "../featureFlagSegments";

/** Boolean feature flag that turns document sharing on and off. */
export const DOCUMENT_SHARING_FLAG_KEY = "document-sharing";

/**
 * Whether this user may create share links. With no flag, sharing is allowed in development
 * and refused in production, so a deployed app shares only after someone creates the flag.
 */
export const canShareDocuments = async ({
  isProduction,
  segments = exampleFeatureFlagSegments,
  user,
}: {
  isProduction: boolean;
  segments?: Record<string, SegmentFunction>;
  user: unknown;
}): Promise<boolean> => {
  const flag = await FeatureFlag.findOneOrNone({
    archived: {$ne: true},
    key: DOCUMENT_SHARING_FLAG_KEY,
  });
  if (!flag) {
    return !isProduction;
  }
  const record = user as {_id?: unknown; id?: string} | undefined;
  const userId = String(record?._id ?? record?.id ?? "");
  return evaluateFlag(flag, userId, user, segments) === true;
};
