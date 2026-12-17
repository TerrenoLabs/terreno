import {afterEach, beforeEach, describe, it} from "bun:test";
import {assert} from "chai";
import mongoose from "mongoose";

import {setupDb} from "../tests";
import {AUDIT_EVENT_SOURCES, createAuditEventModel} from "./auditEventModel";

const deleteAuditEventModel = (): void => {
  if (mongoose.connection.models.TerrenoAuditEvent) {
    mongoose.connection.deleteModel("TerrenoAuditEvent");
  }
};

describe("AuditEvent sources", () => {
  beforeEach(async () => {
    deleteAuditEventModel();
    await setupDb();
  });

  afterEach(() => {
    deleteAuditEventModel();
  });

  it("includes share in AUDIT_EVENT_SOURCES and keeps the existing sources", () => {
    assert.include(AUDIT_EVENT_SOURCES as readonly string[], "share");
    for (const source of ["admin", "modelRouter", "rbac", "security"]) {
      assert.include(AUDIT_EVENT_SOURCES as readonly string[], source);
    }
  });

  it("accepts a share row", async () => {
    const model = createAuditEventModel(mongoose.connection);
    const row = await model.create({
      after: {shareAction: "created"},
      modelName: "DocumentLink",
      operation: "create",
      source: "share",
      verb: "created",
    });
    assert.equal(row.source, "share");
  });

  it("still rejects an unknown source", async () => {
    const model = createAuditEventModel(mongoose.connection);
    let caught: Error | undefined;
    try {
      await model.create({
        modelName: "DocumentLink",
        operation: "create",
        source: "bogus" as never,
        verb: "created",
      });
    } catch (error: unknown) {
      caught = error as Error;
    }
    assert.isDefined(caught);
    assert.match(caught?.message ?? "", /source/);
  });
});
