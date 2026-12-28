import {Box, ConsentChangesPanel, Heading} from "@terreno/ui";
import type React from "react";
import type {ReactElement} from "react";

const previousVersion = {
  agreed: true,
  checkboxes: [{label: "I have read this form.", required: true}],
  content: {en: "unused"},
  defaultLocale: "en",
  respondedAt: "2026-03-03T12:00:00Z",
  version: 2,
};

const previousContent = [
  "## Your data",
  "Keep this paragraph.",
  "We share records with partners.",
  "Data is kept 30 days.",
].join("\n\n");

const currentContent = [
  "## Your data",
  "Keep this paragraph.",
  "Data is kept 90 days.",
  "Disputes are settled by **binding arbitration**.",
].join("\n\n");

const currentCheckboxes = [
  {label: "I have read this form.", required: true},
  {label: "I agree to arbitration.", required: true},
];

export const ConsentChangesPanelDemo: React.FC = (): ReactElement => (
  <Box gap={4} padding={4}>
    <Heading size="md">Text and checkbox changes</Heading>
    <ConsentChangesPanel
      currentCheckboxes={currentCheckboxes}
      currentContent={currentContent}
      currentVersion={3}
      locale="en-US"
      previousContent={previousContent}
      previousVersion={previousVersion}
    />
    <Heading size="md">Declined earlier, text unchanged</Heading>
    <ConsentChangesPanel
      currentCheckboxes={previousVersion.checkboxes}
      currentContent={previousContent}
      currentVersion={3}
      locale="en-US"
      previousContent={previousContent}
      previousVersion={{...previousVersion, agreed: false}}
      testID="consent-changes-panel-unchanged"
    />
  </Box>
);
