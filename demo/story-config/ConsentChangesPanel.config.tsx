import {DemoConfiguration} from "@config";
import {ConsentChangesPanel} from "@terreno/ui";
import React, {type ReactElement} from "react";

import {ConsentChangesPanelDemo} from "../stories/ConsentChangesPanel.stories";

const renderConsentChangesPanelDemo = (): ReactElement => <ConsentChangesPanelDemo />;

export const ConsentChangesPanelConfiguration: DemoConfiguration = {
  a11yNotes: [
    "Each block carries a text label (Added, Removed, Changed, New checkbox) and an accessibility label, so color is never the only cue. Removed words are struck through.",
  ],
  additionalDocumentation: [],
  category: ["Pattern", "Form"],
  component: ConsentChangesPanel,
  demo: renderConsentChangesPanelDemo,
  demoOptions: {size: "lg"},
  description:
    "Shows a returning user what changed in a consent form since they last agreed or declined, with a word-level diff of changed paragraphs.",
  interfaceName: "ConsentChangesPanelProps",
  name: "ConsentChangesPanel",
  props: {},
  related: ["ConsentFormScreen"],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  stories: {
    "Text and checkbox changes": {
      interactions: [
        {action: "expectText", value: "What changed since you last agreed"},
        {action: "press", targetTestID: "consent-form-changes-toggle"},
        {action: "expectText", value: "This form changed since you last agreed"},
      ],
      render: () => <ConsentChangesPanelDemo />,
    },
  },
  usage: {
    do: ["Show it above the full form text so the user can still read the whole form."],
    doNot: ["Do not use it to hide the full text of a changed form."],
  },
  usageExample:
    "import {ConsentChangesPanel} from \"@terreno/ui\";\n\n<ConsentChangesPanel\n  currentContent={current}\n  currentCheckboxes={form.checkboxes}\n  currentVersion={form.version}\n  locale=\"en-US\"\n  previousContent={previous}\n  previousVersion={form.previousVersion}\n/>",
};
