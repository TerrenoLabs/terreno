import {describe, expect, it} from "bun:test";
import {DEFAULT_SIGNATURE_FONTS} from "./TypedSignatureField";
import {
  TERRENO_FONTS,
  TERRENO_HEADING_FONTS,
  TERRENO_SIGNATURE_FONTS,
  TERRENO_TEXT_FONTS,
} from "./terrenoFonts";

describe("TERRENO_FONTS", () => {
  it("holds every text, heading, and signature family", () => {
    const families = Object.keys(TERRENO_FONTS);
    for (const group of [TERRENO_TEXT_FONTS, TERRENO_HEADING_FONTS, TERRENO_SIGNATURE_FONTS]) {
      for (const family of Object.keys(group)) {
        expect(families).toContain(family);
      }
    }
  });

  it("registers every family a default signature font paints with", () => {
    for (const font of DEFAULT_SIGNATURE_FONTS) {
      expect(Object.keys(TERRENO_SIGNATURE_FONTS)).toContain(font.fontFamily);
    }
  });
});
