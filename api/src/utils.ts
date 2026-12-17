import {APIError} from "./errors";
import {loadMongoose} from "./lazyMongoose";
import {logger} from "./logger";

// A better version of mongoose's ObjectId.isValid,
// which falsely will say any 12 character string is valid.
export const isValidObjectId = (id: string): boolean => {
  // The 24-char lowercase hex form is the only string an ObjectId round-trips to. A pure check
  // keeps mongoose off the fetch path.
  if (typeof id === "string" && /^[0-9a-f]{24}$/.test(id)) {
    return true;
  }
  // A 12-char string is a valid ObjectId input that never round-trips; it was never logged.
  if (typeof id !== "string" || id.length !== 12) {
    logger.error(`Error validating object id ${id}: not a 24-character hex string`);
  }
  return false;
};

export const timeout = async (ms: number): Promise<NodeJS.Timeout> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

/**
 * Ensure that all mongoose models are set to strict mode.
 * This validates that models will throw errors when attempting to set
 * properties that aren't defined in the schema.
 *
 * @param ignoredModels - Array of model names to skip validation for
 * @throws Error if any model is not set to strict mode or missing virtual settings
 */
export const checkModelsStrict = (ignoredModels: string[] = []): void => {
  const mongoose = loadMongoose();
  if (!mongoose) {
    return;
  }
  const models = mongoose.modelNames();
  for (const model of models) {
    const schema = mongoose.model(model).schema;

    if (schema.get("toObject")?.virtuals !== true) {
      throw new APIError({
        status: 500,
        title: `Model ${model} toObject.virtuals not set to true`,
      });
    }
    if (schema.get("toJSON")?.virtuals !== true) {
      throw new APIError({
        status: 500,
        title: `Model ${model} toJSON.virtuals not set to true`,
      });
    }

    if (ignoredModels.includes(model)) {
      continue;
    }
    if (schema.get("strict") !== "throw") {
      throw new APIError({
        status: 500,
        title: `Model ${model} is not set to strict mode.`,
      });
    }
  }
};
