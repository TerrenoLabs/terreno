import {diffArrays, diffWords} from "diff";

export interface ConsentDiffCheckbox {
  label: string;
}

export type ConsentDiffPartType = "same" | "added" | "removed";

export interface ConsentDiffPart {
  type: ConsentDiffPartType;
  text: string;
}

export type ConsentDiffBlock =
  | {kind: "added" | "removed"; text: string}
  | {kind: "changed"; parts: ConsentDiffPart[]}
  | {kind: "checkboxAdded" | "checkboxRemoved"; text: string};

export interface ConsentDiffResult {
  blocks: ConsentDiffBlock[];
  unchangedCount: number;
  hasTextChanges: boolean;
}

export interface ComputeConsentDiffOptions {
  previous: string;
  current: string;
  previousCheckboxes?: ConsentDiffCheckbox[];
  currentCheckboxes?: ConsentDiffCheckbox[];
}

// A removed paragraph and an added paragraph merge into one "changed" block at this word overlap.
const CHANGED_OVERLAP_THRESHOLD = 0.5;

// Paragraphs are split on blank lines; line endings and trailing whitespace never count as changes.
const splitParagraphs = (text: string): string[] => {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
};

const wordSet = (text: string): Set<string> => {
  return new Set(
    text
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length > 0)
  );
};

const wordOverlap = (a: string, b: string): number => {
  const aWords = wordSet(a);
  const bWords = wordSet(b);
  const largest = Math.max(aWords.size, bWords.size);
  if (largest === 0) {
    return 0;
  }
  let shared = 0;
  aWords.forEach((word) => {
    if (bWords.has(word)) {
      shared += 1;
    }
  });
  return shared / largest;
};

const diffParagraphWords = (previous: string, current: string): ConsentDiffPart[] => {
  return diffWords(previous, current).map((part) => ({
    text: part.value,
    type: part.added ? "added" : part.removed ? "removed" : "same",
  }));
};

// Pairs each removed paragraph with the added paragraph in the same position when they are alike.
const resolveReplacement = (removed: string[], added: string[]): ConsentDiffBlock[] => {
  const blocks: ConsentDiffBlock[] = [];
  const length = Math.max(removed.length, added.length);
  for (let i = 0; i < length; i++) {
    const removedText = removed[i];
    const addedText = added[i];
    if (
      removedText !== undefined &&
      addedText !== undefined &&
      wordOverlap(removedText, addedText) >= CHANGED_OVERLAP_THRESHOLD
    ) {
      blocks.push({kind: "changed", parts: diffParagraphWords(removedText, addedText)});
      continue;
    }
    if (removedText !== undefined) {
      blocks.push({kind: "removed", text: removedText});
    }
    if (addedText !== undefined) {
      blocks.push({kind: "added", text: addedText});
    }
  }
  return blocks;
};

const diffCheckboxes = (
  previous: ConsentDiffCheckbox[],
  current: ConsentDiffCheckbox[]
): ConsentDiffBlock[] => {
  const previousLabels = new Set(previous.map((checkbox) => checkbox.label));
  const currentLabels = new Set(current.map((checkbox) => checkbox.label));
  const blocks: ConsentDiffBlock[] = [];
  currentLabels.forEach((label) => {
    if (!previousLabels.has(label)) {
      blocks.push({kind: "checkboxAdded", text: label});
    }
  });
  previousLabels.forEach((label) => {
    if (!currentLabels.has(label)) {
      blocks.push({kind: "checkboxRemoved", text: label});
    }
  });
  return blocks;
};

export const computeConsentDiff = ({
  previous,
  current,
  previousCheckboxes = [],
  currentCheckboxes = [],
}: ComputeConsentDiffOptions): ConsentDiffResult => {
  const paragraphDiff = diffArrays(splitParagraphs(previous), splitParagraphs(current));
  const textBlocks: ConsentDiffBlock[] = [];
  let unchangedCount = 0;
  let pendingRemoved: string[] = [];

  const flushRemoved = (): void => {
    if (pendingRemoved.length > 0) {
      textBlocks.push(...resolveReplacement(pendingRemoved, []));
      pendingRemoved = [];
    }
  };

  paragraphDiff.forEach((part) => {
    if (part.removed) {
      flushRemoved();
      pendingRemoved = part.value;
      return;
    }
    if (part.added) {
      textBlocks.push(...resolveReplacement(pendingRemoved, part.value));
      pendingRemoved = [];
      return;
    }
    flushRemoved();
    unchangedCount += part.value.length;
  });
  flushRemoved();

  return {
    blocks: [...textBlocks, ...diffCheckboxes(previousCheckboxes, currentCheckboxes)],
    hasTextChanges: textBlocks.length > 0,
    unchangedCount,
  };
};
