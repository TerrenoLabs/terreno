import {DemoConfiguration} from "@config";
import {
  BooleanFieldDemo,
  BooleanFieldDisabledDemo,
  BooleanFieldDisabledWithTitleDemo,
  BooleanFieldNoLabelDemo,
  BooleanFieldWithStoredStateDemo,
  BooleanFieldWithTitleDemo,
} from "@stories/BooleanField.stories";
import {BooleanField} from "@terreno/ui";
import React from "react";

export const BooleanFieldConfiguration: DemoConfiguration = {
  usageExample: "import {BooleanField} from \"@terreno/ui\";\n\n<BooleanField />",
  name: "Boolean field",
  component: BooleanField,
  related: ["CheckBox", "Radio"],
  description:
    "Use the Boolean field for single cell options that can be turned on and off only. Also called 'toggle fields' and 'switch fields'.",
  a11yNotes: [
    "Users should be able to use the tab key to focus on the switch, and then the enter/space keys to interact with it.",
    "Switches should have labels that can be read by screen readers.",
    "Users should be able to click the labels to interact with the toggle.",
  ],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23988",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [{name: "NN/g article", link: "https://www.nngroup.com/articles/"}],
  interfaceName: "BooleanFieldProps",
  usage: {
    do: [
      "Use a boolean field for a binary option that can be either active or inactive.",
      "Use this for an immediate state change. For example, turning off airplane mode.",
      "Communicate why a boolean field is disabled.",
      "Be concise; this is microcopy.",
    ],
    doNot: [
      "Do not use boolean to choose between non-binary options. Instead, use a multiselect (checkbox) or radio field.",
      "Do not truncate text.",
    ],
  },
  props: {},
  demo: BooleanFieldDemo,
  demoOptions: {},
  stories: {
    "Boolean Field": {
      interactions: [
        {action: "expectText", value: "Boolean field"},
        {action: "press", targetTestID: "boolean-field-demo.switch"},
      ],
      render: () => <BooleanFieldDemo />,
    },
    "Boolean Field with Title": {
      interactions: [
        {action: "expectText", value: "Boolean field"},
      ],
      render: () => <BooleanFieldWithTitleDemo />,
    },
    "Disabled Boolean Field": {
      interactions: [
        {action: "expectText", value: "Boolean field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: () => <BooleanFieldDisabledDemo />,
    },
    "Disabled Boolean Field with Title": {
      interactions: [
        {action: "expectText", value: "Boolean field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: () => <BooleanFieldDisabledWithTitleDemo />,
    },
    "Boolean Field without label": {
      interactions: [
        {action: "press", targetTestID: "boolean-field-no-label.switch"},
      ],
      render: () => <BooleanFieldNoLabelDemo />,
    },
    "Boolean Field with Stored State": {
      interactions: [
        {action: "expectText", value: "Persistent Boolean Field"},
        {action: "expectText", value: "This value persists after page refresh. Try"},
      ],
      render: () => <BooleanFieldWithStoredStateDemo />,
    },
  },
};
