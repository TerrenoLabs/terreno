import {DateTime} from "luxon";
import mongoose from "mongoose";

import {APIError} from "../errors";
import type {RateLimitConsumeArgs, RateLimitConsumeResult, RateLimitStore} from "./types";

/** @internal */
export const RATE_LIMIT_HITS_COLLECTION = "rateLimitHits";

const ensureIndexes = async (collection: mongoose.mongo.Collection): Promise<void> => {
  await collection.createIndex({key: 1}, {unique: true});
  await collection.createIndex({expiresAt: 1}, {expireAfterSeconds: 0});
};

/** How long a request waits for the mongoose connection to open, matching mongoose's buffer. */
const DEFAULT_CONNECTION_WAIT_MS = 10_000;

interface MongoRateLimitStoreOptions {
  /** Defaults to the default mongoose connection. */
  connection?: mongoose.Connection;
  connectionWaitMs?: number;
}

// Waits for the connection to open, as mongoose buffers model commands, so requests that reach
// a freshly bound server before Mongo connects are limited instead of failing.
const waitForOpenDb = async (
  connection: mongoose.Connection,
  waitMs: number
): Promise<mongoose.mongo.Db | undefined> => {
  if (connection.readyState === mongoose.ConnectionStates.connected && connection.db) {
    return connection.db;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    connection.asPromise().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
  return connection.readyState === mongoose.ConnectionStates.connected ? connection.db : undefined;
};

export const createMongoRateLimitStore = ({
  connection = mongoose.connection,
  connectionWaitMs = DEFAULT_CONNECTION_WAIT_MS,
}: MongoRateLimitStoreOptions = {}): RateLimitStore => {
  let indexed = false;

  const consume = async ({
    key,
    max,
    windowMs,
    now,
  }: RateLimitConsumeArgs): Promise<RateLimitConsumeResult> => {
    const db = await waitForOpenDb(connection, connectionWaitMs);
    if (!db) {
      throw new APIError({
        status: 503,
        title: "Mongo rate limit store has no open mongoose connection",
      });
    }
    const collection = db.collection(RATE_LIMIT_HITS_COLLECTION);
    if (!indexed) {
      await ensureIndexes(collection);
      indexed = true;
    }

    const nowDate = DateTime.fromMillis(now).toJSDate();
    const resetAtDate = DateTime.fromMillis(now + windowMs).toJSDate();
    const updated = await collection.findOneAndUpdate(
      {key},
      [
        {
          $set: {
            expiresAt: {
              $cond: [
                {$and: [{$ne: ["$expiresAt", null]}, {$gt: ["$expiresAt", nowDate]}]},
                "$expiresAt",
                resetAtDate,
              ],
            },
            hits: {
              $cond: [
                {$and: [{$ne: ["$expiresAt", null]}, {$gt: ["$expiresAt", nowDate]}]},
                {$add: [{$ifNull: ["$hits", 0]}, 1]},
                1,
              ],
            },
            key,
          },
        },
      ],
      {returnDocument: "after", upsert: true}
    );

    const hits = Number(updated?.hits ?? 1);
    const expiresAt = updated?.expiresAt;
    const resetAt =
      expiresAt != null ? DateTime.fromJSDate(expiresAt as Date).toMillis() : now + windowMs;
    return {
      allowed: hits <= max,
      remaining: Math.max(0, max - hits),
      resetAt,
    };
  };

  return {consume};
};
