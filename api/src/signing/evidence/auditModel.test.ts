import {describe, expect, it, spyOn} from "bun:test";
import mongoose from "mongoose";

import {checkModelsStrict} from "../../utils";
import {SigningAuditEvent} from "./audit";

describe("SigningAuditEvent model", () => {
  it("passes checkModelsStrict like every other registered model", () => {
    expect(SigningAuditEvent.modelName).toBe("SigningAuditEvent");
    // Other suites register unrelated fixture schemas on the shared connection.
    const names = spyOn(mongoose, "modelNames").mockReturnValue([SigningAuditEvent.modelName]);
    try {
      expect(() => checkModelsStrict()).not.toThrow();
    } finally {
      names.mockRestore();
    }
  });
});
