import {afterEach, beforeAll, describe, expect, it} from "bun:test";
import {isAPIError} from "@terreno/api";
import mongoose from "mongoose";

import {ARTIFACT_NAME_TAKEN, Artifact} from "./artifact";

describe("Artifact model save error hook", () => {
  beforeAll(async () => {
    // The unique {kind, name, scopeKey} index must exist for a duplicate save to reach Mongo's 11000.
    await Artifact.init();
  });

  afterEach(async () => {
    await mongoose.connection.collection("artifacts").deleteMany({});
  });

  const save = async (fields: Record<string, unknown>): Promise<unknown> => {
    try {
      await new Artifact(fields).save();
      return undefined;
    } catch (error) {
      return error;
    }
  };

  it("maps a duplicate name in the same scope and kind (ignoring case) to 409 'That name is already taken'", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    expect(await save({kind: "image", name: "Poster", ownerId})).toBeUndefined();

    const error = await save({kind: "image", name: "poster", ownerId});

    expect(isAPIError(error)).toBe(true);
    expect((error as {status: number}).status).toBe(409);
    expect((error as {title: string}).title).toBe(ARTIFACT_NAME_TAKEN);
    expect(await mongoose.connection.collection("artifacts").countDocuments({})).toBe(1);
  });

  it("passes other save errors through unchanged", async () => {
    const error = await save({kind: "image", ownerId: new mongoose.Types.ObjectId()});

    expect(isAPIError(error)).toBe(false);
    expect(error).toBeInstanceOf(mongoose.Error.ValidationError);
    expect((error as mongoose.Error.ValidationError).errors.name).toBeDefined();
    expect(await mongoose.connection.collection("artifacts").countDocuments({})).toBe(0);
  });
});
