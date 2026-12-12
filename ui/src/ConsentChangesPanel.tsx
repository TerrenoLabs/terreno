import {DateTime} from "luxon";
import React, {useCallback, useMemo, useState} from "react";
import {Text as NativeText, Pressable} from "react-native";

import {Box} from "./Box";
import type {TextColor} from "./Common";
import {
  type ConsentDiffBlock,
  type ConsentDiffPart,
  type ConsentDiffPartType,
  computeConsentDiff,
} from "./consentDiff";
import {Text} from "./Text";
import {useTheme} from "./Theme";
import type {ConsentFormPublic} from "./useConsentForms";

export interface ConsentChangesPanelProps {
  currentCheckboxes: ConsentFormPublic["checkboxes"];
  currentContent: string;
  currentVersion: number;
  locale: string;
  /** Called after the reader shows or hides the list of changes. */
  onToggle?: () => void;
  previousContent: string;
  previousVersion: NonNullable<ConsentFormPublic["previousVersion"]>;
  testID?: string;
}

const BLOCK_LABELS: Record<ConsentDiffBlock["kind"], string> = {
  added: "Added",
  changed: "Changed",
  checkboxAdded: "New checkbox",
  checkboxRemoved: "Removed checkbox",
  removed: "Removed",
};

const BLOCK_SURFACES: Record<
  ConsentDiffBlock["kind"],
  "successLight" | "errorLight" | "warningLight"
> = {
  added: "successLight",
  changed: "warningLight",
  checkboxAdded: "successLight",
  checkboxRemoved: "errorLight",
  removed: "errorLight",
};

const BLOCK_LABEL_COLORS: Record<ConsentDiffBlock["kind"], TextColor> = {
  // Success green is 4.13:1 on the light changed fill; bold and underline mark additions.
  added: "primary",
  changed: "warning",
  checkboxAdded: "primary",
  checkboxRemoved: "primary",
  // Not the error text color: on the dark theme's warning fill it is 4.35:1, under AA. The
  // strikethrough carries the meaning.
  removed: "primary",
};

const PART_COLORS: Record<ConsentDiffPartType, TextColor> = {
  // Success green is 4.13:1 on the light changed fill; bold and underline mark additions.
  added: "primary",
  // Not the error text color: on the dark theme's warning fill it is 4.35:1, under AA. The
  // strikethrough carries the meaning.
  removed: "primary",
  same: "primary",
};

// Diffs run on plain text, so headings, list markers, and emphasis marks never show as changes.
const stripMarkdown = (markdown: string): string => {
  return markdown
    .split(/\r\n?|\n/)
    .map((line) => {
      // An ATX heading needs one to six hashes followed by whitespace; "#123" is literal text.
      const withoutMarker = /^\s{0,3}#{1,6}\s+/.test(line)
        ? line.replace(/^\s{0,3}#{1,6}\s+/, "")
        : line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "");
      // Negated classes keep bold stripping linear: a lazy ".*?" rescans from every marker.
      return withoutMarker
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*(\S(?:.*?\S)?)\*/g, "$1")
        .replace(/(^|\W)_(\S(?:.*?\S)?)_(?=\W|$)/g, "$1$2");
    })
    .join("\n");
};

const describeParts = (parts: ConsentDiffPart[]): string => {
  return parts
    .map((part) => {
      if (part.type === "same") {
        return part.text;
      }
      return `${part.type === "added" ? "added" : "removed"} ${part.text.trim()}`;
    })
    .join(" ");
};

const blockAccessibilityLabel = (block: ConsentDiffBlock): string => {
  const label = BLOCK_LABELS[block.kind];
  if (block.kind === "changed") {
    return `${label}: ${describeParts(block.parts)}`;
  }
  return `${label}: ${block.text}`;
};

const BlockBody: React.FC<{block: ConsentDiffBlock}> = ({block}) => {
  const {theme} = useTheme();
  if (block.kind !== "changed") {
    if (block.kind === "removed" || block.kind === "checkboxRemoved") {
      return (
        <Text color="secondaryDark">
          <NativeText style={{textDecorationLine: "line-through"}}>{block.text}</NativeText>
        </Text>
      );
    }
    return <Text color="primary">{block.text}</Text>;
  }
  return (
    <Text>
      {block.parts.map((part, index) => {
        if (part.type === "same") {
          return part.text;
        }
        return (
          <NativeText
            key={index}
            style={{
              color: theme.text[PART_COLORS[part.type]],
              fontWeight: part.type === "added" ? "bold" : undefined,
              textDecorationLine: part.type === "removed" ? "line-through" : "underline",
            }}
          >
            {part.text}
          </NativeText>
        );
      })}
    </Text>
  );
};

export const ConsentChangesPanel: React.FC<ConsentChangesPanelProps> = ({
  currentCheckboxes,
  currentContent,
  currentVersion,
  locale,
  onToggle,
  previousContent,
  previousVersion,
  testID = "consent-form-changes-panel",
}) => {
  const [isExpanded, setIsExpanded] = useState<boolean>(true);

  const handleToggle = useCallback((): void => {
    setIsExpanded((value) => !value);
    onToggle?.();
  }, [onToggle]);

  const diff = useMemo(
    () =>
      computeConsentDiff({
        current: stripMarkdown(currentContent),
        currentCheckboxes,
        previous: stripMarkdown(previousContent),
        previousCheckboxes: previousVersion.checkboxes,
      }),
    [currentCheckboxes, currentContent, previousContent, previousVersion.checkboxes]
  );

  const verb = previousVersion.agreed ? "agreed" : "declined";
  const date = DateTime.fromISO(previousVersion.respondedAt)
    .setLocale(locale)
    .toLocaleString(DateTime.DATE_MED);
  const hasChanges = diff.blocks.length > 0;
  const isShowingBlocks = isExpanded || !hasChanges;
  const changeCount = diff.blocks.length;

  let subline = `Version ${previousVersion.version}, ${verb} ${date} → version ${currentVersion}`;
  if (!isShowingBlocks) {
    subline += ` · ${changeCount} ${changeCount === 1 ? "change" : "changes"}`;
  }
  const heading = isShowingBlocks
    ? `What changed since you last ${verb}`
    : `This form changed since you last ${verb}`;

  return (
    <Box border="default" gap={3} padding={4} rounding="md" testID={testID}>
      <Box alignItems="center" direction="row" gap={2} justifyContent="between">
        <Box flex="grow" gap={1}>
          <Text accessibilityRole="header" bold testID="consent-form-changes-heading">
            {heading}
          </Text>
          <Text color="secondaryDark" size="sm" testID="consent-form-changes-subline">
            {subline}
          </Text>
        </Box>
        {hasChanges ? (
          <Pressable
            accessibilityHint={
              isExpanded ? "Hides the list of changes" : "Shows the list of changes"
            }
            accessibilityRole="button"
            onPress={handleToggle}
            style={{paddingHorizontal: 8, paddingVertical: 4}}
            testID="consent-form-changes-toggle"
          >
            <Text color="link" underline>
              {isExpanded ? "Hide changes" : "Show changes"}
            </Text>
          </Pressable>
        ) : null}
      </Box>
      {hasChanges ? null : (
        <Text testID="consent-form-changes-none">The text of this form has not changed.</Text>
      )}
      {hasChanges && isExpanded
        ? diff.blocks.map((block, index) => (
            <Box
              accessibilityLabel={blockAccessibilityLabel(block)}
              color={BLOCK_SURFACES[block.kind]}
              gap={1}
              key={index}
              padding={3}
              rounding="md"
              testID={`consent-form-changes-block-${index}`}
            >
              <Text
                bold
                color={BLOCK_LABEL_COLORS[block.kind]}
                size="sm"
                testID={`consent-form-changes-block-${index}-label`}
              >
                {BLOCK_LABELS[block.kind]}
              </Text>
              <BlockBody block={block} />
            </Box>
          ))
        : null}
      {isShowingBlocks && diff.unchangedCount > 0 ? (
        <Text color="secondaryDark" size="sm" testID="consent-form-changes-unchanged">
          {`${diff.unchangedCount} ${diff.unchangedCount === 1 ? "section" : "sections"} unchanged`}
        </Text>
      ) : null}
    </Box>
  );
};
