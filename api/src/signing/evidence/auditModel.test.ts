import {describe, expect, it} from "bun:test";

import {checkModelsStrict} from "../../utils";
import {SigningAuditEvent} from "./audit";

describe("SigningAuditEvent model", () => {
  it("passes checkModelsStrict like every other registered model", () => {
    expect(SigningAuditEvent.modelName).toBe("SigningAuditEvent");
    expect(() => checkModelsStrict(["User"])).not.toThrow();
  });
});
