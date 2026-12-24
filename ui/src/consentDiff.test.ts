import {describe, expect, it} from "bun:test";

import {computeConsentDiff} from "./consentDiff";

describe("computeConsentDiff", () => {
  it("returns no blocks for identical text", () => {
    const result = computeConsentDiff({current: "P1\n\nP2\n\nP3", previous: "P1\n\nP2\n\nP3"});
    expect(result.blocks).toEqual([]);
    expect(result.hasTextChanges).toBe(false);
    expect(result.unchangedCount).toBe(3);
  });

  it("marks an appended paragraph as added", () => {
    const result = computeConsentDiff({current: "P1\n\nP2\n\nP3", previous: "P1\n\nP2"});
    expect(result.blocks).toEqual([{kind: "added", text: "P3"}]);
    expect(result.unchangedCount).toBe(2);
    expect(result.hasTextChanges).toBe(true);
  });

  it("marks a dropped paragraph as removed", () => {
    const result = computeConsentDiff({current: "P1", previous: "P1\n\nP2"});
    expect(result.blocks).toEqual([{kind: "removed", text: "P2"}]);
    expect(result.unchangedCount).toBe(1);
    expect(result.hasTextChanges).toBe(true);
  });

  it("merges a similar replaced paragraph into one changed block with word parts", () => {
    const result = computeConsentDiff({
      current: "Data kept 90 days.",
      previous: "Data kept 30 days.",
    });
    expect(result.blocks).toEqual([
      {
        kind: "changed",
        parts: [
          {text: "Data kept ", type: "same"},
          {text: "30", type: "removed"},
          {text: "90", type: "added"},
          {text: " days.", type: "same"},
        ],
      },
    ]);
    expect(result.hasTextChanges).toBe(true);
  });

  it("keeps an unrelated replacement as separate removed then added blocks", () => {
    const result = computeConsentDiff({
      current: "Completely different wording here.",
      previous: "Alpha beta gamma delta.",
    });
    expect(result.blocks).toEqual([
      {kind: "removed", text: "Alpha beta gamma delta."},
      {kind: "added", text: "Completely different wording here."},
    ]);
  });

  it("pairs an edited paragraph with its match when a new paragraph is inserted before it", () => {
    const result = computeConsentDiff({
      current: "Intro.\n\nBrand new zebra clause.\n\nData kept 90 days.",
      previous: "Intro.\n\nData kept 30 days.",
    });
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks).toContainEqual({
      kind: "changed",
      parts: [
        {text: "Data kept ", type: "same"},
        {text: "30", type: "removed"},
        {text: "90", type: "added"},
        {text: " days.", type: "same"},
      ],
    });
    expect(result.blocks).toContainEqual({kind: "added", text: "Brand new zebra clause."});
    expect(result.unchangedCount).toBe(1);
  });

  it("pairs each removed paragraph with the most alike added paragraph", () => {
    const result = computeConsentDiff({
      current: "Data kept 60 weeks.\n\nData kept 90 days.",
      previous: "Data kept 30 days.",
    });
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks).toContainEqual({
      kind: "changed",
      parts: [
        {text: "Data kept ", type: "same"},
        {text: "30", type: "removed"},
        {text: "90", type: "added"},
        {text: " days.", type: "same"},
      ],
    });
    expect(result.blocks).toContainEqual({kind: "added", text: "Data kept 60 weeks."});
  });

  it("pairs a removed paragraph with the earlier of two equally alike added paragraphs", () => {
    const result = computeConsentDiff({
      current: "Data kept 60 days.\n\nData kept 90 days.",
      previous: "Data kept 30 days.",
    });
    expect(result.blocks).toContainEqual({
      kind: "changed",
      parts: [
        {text: "Data kept ", type: "same"},
        {text: "30", type: "removed"},
        {text: "60", type: "added"},
        {text: " days.", type: "same"},
      ],
    });
    expect(result.blocks).toContainEqual({kind: "added", text: "Data kept 90 days."});
  });

  it("ignores CRLF and trailing whitespace differences", () => {
    const result = computeConsentDiff({
      current: "P1\n\nP2",
      previous: "P1  \r\n\r\nP2 \r\n",
    });
    expect(result.blocks).toEqual([]);
    expect(result.hasTextChanges).toBe(false);
    expect(result.unchangedCount).toBe(2);
  });

  it("reports an added checkbox", () => {
    const result = computeConsentDiff({
      current: "P1",
      currentCheckboxes: [{label: "A"}, {label: "B"}],
      previous: "P1",
      previousCheckboxes: [{label: "A"}],
    });
    expect(result.blocks).toContainEqual({kind: "checkboxAdded", text: "B"});
    expect(result.blocks).toHaveLength(1);
  });

  it("reports a removed checkbox", () => {
    const result = computeConsentDiff({
      current: "P1",
      currentCheckboxes: [],
      previous: "P1",
      previousCheckboxes: [{label: "A"}],
    });
    expect(result.blocks).toContainEqual({kind: "checkboxRemoved", text: "A"});
  });

  it("marks every current paragraph added when previous is empty", () => {
    const result = computeConsentDiff({current: "P1\n\nP2", previous: ""});
    expect(result.blocks).toEqual([
      {kind: "added", text: "P1"},
      {kind: "added", text: "P2"},
    ]);
    expect(result.unchangedCount).toBe(0);
    expect(result.hasTextChanges).toBe(true);
  });

  it("treats missing checkbox lists as empty", () => {
    const result = computeConsentDiff({current: "P1", previous: "P1"});
    expect(result.blocks).toEqual([]);
  });
});
