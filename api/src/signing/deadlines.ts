import type {DateTime} from "luxon";
import {SigningEnvelope} from "./signingEnvelope";

/** Moves every sent envelope past its deadline to expired; safe to run repeatedly. */
export const expire = async ({now}: {now: DateTime}): Promise<{expired: number}> => {
  const result = await SigningEnvelope.updateMany(
    {expiresAt: {$lt: now.toJSDate()}, status: "sent"},
    {$set: {status: "expired"}}
  );
  return {expired: result.modifiedCount};
};
