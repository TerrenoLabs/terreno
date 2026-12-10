import {Accordion, Box, Card, Heading, type SurfaceColor, Text} from "@terreno/ui";
import React, {memo} from "react";
import {useSectionCollapse} from "../shell/sectionCollapseStore";
import {displayReviewValue, type ReviewPanelField, wordCount} from "./reviewTypes";

const LONG_FIELD_WORDS = 40;

const FieldValue: React.FC<{field: ReviewPanelField}> = ({field}) => {
  const collapse = useSectionCollapse();
  const sectionId = `review.field.${field.key}`;
  const value = displayReviewValue(field.value);
  const words = wordCount(field.value);
  const body = (
    <Box gap={1}>
      <Text>{value}</Text>
      {field.note ? (
        <Text color="secondaryLight" size="sm">
          {field.note}
        </Text>
      ) : undefined}
    </Box>
  );
  if (words <= LONG_FIELD_WORDS) {
    return (
      <Box gap={1} testID={`ai-review-field-${field.key}`}>
        <Text bold>{field.label}</Text>
        {body}
      </Box>
    );
  }
  return (
    <Accordion
      isCollapsed={collapse.isCollapsed(sectionId)}
      onToggle={collapse.onToggle(sectionId)}
      subtitle={`${words} words`}
      testID={`ai-review-field-${field.key}`}
      title={field.label}
    >
      {body}
    </Accordion>
  );
};

export interface ReviewReadOnlyPanelProps {
  /** Card surface; `ai` marks content the model wrote. */
  color?: SurfaceColor;
  fields: ReviewPanelField[];
  title: string;
}

const ReviewReadOnlyPanelComponent: React.FC<ReviewReadOnlyPanelProps> = ({
  color = "base",
  fields,
  title,
}) => (
  <Box gap={2} width="100%">
    <Heading size="lg">{title}</Heading>
    <Card color={color} flex="grow" padding={4} width="100%">
      <Box gap={3}>
        {fields.length === 0 ? (
          <Text color="secondaryLight">No data recorded.</Text>
        ) : (
          fields.map((field) => <FieldValue field={field} key={field.key} />)
        )}
      </Box>
    </Card>
  </Box>
);

/** Memoized so typing a note or answering a question does not re-render every field. */
export const ReviewReadOnlyPanel = memo(ReviewReadOnlyPanelComponent);
ReviewReadOnlyPanel.displayName = "ReviewReadOnlyPanel";
