import {describe, expect, it} from "bun:test";

import {blocksJsonSchema} from "./jsonSchema";
import {parseBlocks} from "./parse";
import {blockPlainText} from "./plainText";
import {blocksPromptSection} from "./prompt";
import {validateBlocks} from "./validate";

const ID = "6710c2a4f1a2b3c4d5e6f708";

const artifact = (fields: Record<string, unknown>): Record<string, unknown> => {
  const block: Record<string, unknown> = {};
  block.type = "artifact";
  Object.assign(block, fields);
  return block;
};

const documentWith = (...blocks: unknown[]): unknown => {
  const doc: Record<string, unknown> = {};
  doc.v = 1;
  doc.blocks = blocks;
  return doc;
};

const codesOf = (value: unknown): string[] => {
  const result = validateBlocks(value);
  return result.ok ? [] : result.errors.map((error) => error.code);
};

describe("artifact block", () => {
  it("accepts a bare 24-hex id ref", () => {
    expect(validateBlocks(documentWith(artifact({alt: "Logo", ref: ID}))).ok).toBe(true);
  });

  it("accepts an id@version ref and an optional id", () => {
    expect(validateBlocks(documentWith(artifact({alt: "Logo", ref: `${ID}@3`}))).ok).toBe(true);
    expect(
      validateBlocks(documentWith(artifact({alt: "Logo", id: "hero", ref: `${ID}@12`}))).ok
    ).toBe(true);
  });

  it("parses a YAML artifact block", () => {
    const parsed = parseBlocks(
      `v: 1\nblocks:\n  - type: artifact\n    ref: "${ID}@2"\n    alt: Logo\n`
    );
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed)).toContain('"artifact"');
  });

  it.each(["@v0", "@x", "@0", "@", "@-1", "@1.5"])(
    "rejects ref suffix %s as INVALID_FORMAT",
    (s) => {
      expect(codesOf(documentWith(artifact({alt: "Logo", ref: `${ID}${s}`})))).toContain(
        "INVALID_FORMAT"
      );
    }
  );

  it("rejects a 23-char id as INVALID_FORMAT", () => {
    expect(codesOf(documentWith(artifact({alt: "Logo", ref: ID.slice(0, 23)})))).toContain(
      "INVALID_FORMAT"
    );
  });

  it("rejects a 25-char id and a non-hex id", () => {
    expect(codesOf(documentWith(artifact({alt: "Logo", ref: `${ID}a`})))).toContain(
      "INVALID_FORMAT"
    );
    expect(codesOf(documentWith(artifact({alt: "Logo", ref: `${"z".repeat(24)}`})))).toContain(
      "INVALID_FORMAT"
    );
  });

  it("rejects an empty alt", () => {
    expect(codesOf(documentWith(artifact({alt: "", ref: ID})))).toContain("TOO_SHORT");
  });

  it("rejects a missing alt or ref", () => {
    expect(codesOf(documentWith(artifact({ref: ID})))).toContain("MISSING_REQUIRED");
    expect(codesOf(documentWith(artifact({alt: "Logo"})))).toContain("MISSING_REQUIRED");
  });

  it("rejects unknown fields", () => {
    expect(codesOf(documentWith(artifact({alt: "Logo", ref: ID, src: "x"})))).toContain(
      "UNKNOWN_KEY"
    );
  });

  it("is valid inside columns and card", () => {
    const leaf = artifact({alt: "Logo", ref: ID});
    const columns: Record<string, unknown> = {};
    columns.type = "columns";
    columns.children = [leaf, artifact({alt: "Other", ref: `${ID}@2`})];
    const card: Record<string, unknown> = {};
    card.type = "card";
    card.children = [leaf];
    expect(validateBlocks(documentWith(columns)).ok).toBe(true);
    expect(validateBlocks(documentWith(card)).ok).toBe(true);
  });

  it("blockPlainText returns the alt", () => {
    expect(blockPlainText(artifact({alt: "Company logo", ref: ID}) as never)).toBe("Company logo");
  });

  it("the prompt section leaves the artifact block out by default", () => {
    expect(blocksPromptSection({})).not.toContain("artifact");
  });

  it("the prompt section teaches the artifact block when artifacts is on", () => {
    const section = blocksPromptSection({artifacts: true});
    expect(section).toContain(", artifact");
    expect(section).toContain("artifact requires ref and alt.");
  });

  it("the generated JSON schema includes the artifact type", () => {
    // blocksJsonSchema is a precomputed object, not a function.
    expect(JSON.stringify(blocksJsonSchema)).toContain('"artifact"');
  });
});
