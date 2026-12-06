import {describe, expect, it} from "bun:test";

import {isImageOutputModel} from "./generateImageTool";

describe("isImageOutputModel", () => {
  it("treats ids with image in them as image-output models", () => {
    expect(isImageOutputModel("gemini-3-pro-image")).toBe(true);
    expect(isImageOutputModel("gemini-2.5-flash-image")).toBe(true);
  });

  it("treats Nano Banana ids as image-output models", () => {
    expect(isImageOutputModel("gemini-nano-banana-2.1")).toBe(true);
  });

  it("treats chat models and a missing id as tool-capable", () => {
    expect(isImageOutputModel("gemini-4-neon")).toBe(false);
    expect(isImageOutputModel("gemini-3.8-flash")).toBe(false);
    expect(isImageOutputModel(undefined)).toBe(false);
    expect(isImageOutputModel("")).toBe(false);
  });
});
