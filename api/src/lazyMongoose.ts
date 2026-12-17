import type * as MongooseTypes from "mongoose";
import {lazyRequire} from "./lazyRequire";

/**
 * Mongoose, loaded on first use so a fetch-only bundle never evaluates it. Returns `undefined`
 * where it cannot load.
 */
export const loadMongoose = (): typeof MongooseTypes | undefined => {
  const loaded = lazyRequire<{default?: typeof MongooseTypes} & typeof MongooseTypes>("mongoose");
  return loaded?.default ?? loaded;
};
