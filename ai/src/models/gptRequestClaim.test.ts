import {describe, expect, it} from "bun:test";

import {GptRequestClaim} from "./gptRequestClaim";

describe("GptRequestClaim model", () => {
  it("meets the strict-model check a TerrenoApp runs at startup", () => {
    const {schema} = GptRequestClaim;
    expect(schema.get("strict")).toBe("throw");
    expect(schema.get("toJSON")?.virtuals).toBe(true);
    expect(schema.get("toObject")?.virtuals).toBe(true);
  });
});
