import * as jsonwebtoken from "jsonwebtoken";
import * as mongoose from "mongoose";

import * as betterAuthSetup from "./betterAuthSetup";
import {provideLazyModule} from "./lazyRequire";
import * as organizationModel from "./orgs/organizationModel";
import * as mongoStore from "./rateLimit/mongoStore";
import * as redisStore from "./rateLimit/redisStore";
import * as sentryBunAdapter from "./sentryBunAdapter";
import * as winstonSetup from "./winstonSetup";

/**
 * Every module the portable core loads with `lazyRequire`, keyed by the specifier it passes.
 * `TerrenoApp` imports this file, so a compiled binary or a bundled function carries these
 * modules and `lazyRequire` finds them without reading the filesystem. A Workers bundle never
 * imports `TerrenoApp`, so none of them reach it.
 */
export const NODE_LAZY_MODULES: Record<string, unknown> = {
  betterAuthSetup,
  jsonwebtoken,
  mongoose,
  mongoStore,
  organizationModel,
  redisStore,
  sentryBunAdapter,
  winstonSetup,
};

for (const [specifier, loaded] of Object.entries(NODE_LAZY_MODULES)) {
  provideLazyModule(specifier, loaded);
}
