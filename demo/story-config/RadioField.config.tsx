import {DemoConfiguration} from "@config";
import {RadioFieldDemo, RadioFieldsLeftText, RadioFieldsRightText} from "@stories/RadioField.stories";
import {RadioField} from "@terreno/ui";
import React from "react";

export const RadioFieldConfiguration: DemoConfiguration = {
  usageExample: "import {RadioField} from \"@terreno/ui\";\n\n<RadioField />",
  name: "Radio field",
  component: RadioField,
  related: ["Radio", "Checkbox"],
  description:
    "Radio fields are used for selecting only 1 item from a list of 2 or more items. If you have a binary choice, consider using checkboxes or toggles instead.",
  a11yNotes: [
    "Labels should be readable by screen readers.",
    "Labels should be able to be clicked or tapped to select a radio field.",
    "Keyboards should be able to tab back and forth between the radio buttons.",
    "The radio buttons should have a focus state.",
  ],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23993",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "RadioFieldProps",
  usage: {
    do: ["Use radio buttons when only one option can be selected from a list."],
    doNot: [
      "Do not use radio buttons when there’s only one option to be selected. Use a checkbox or switch instead.",
    ],
  },
  props: {},
  demo: RadioFieldDemo,
  demoOptions: {
    controls: {
      title: {
        type: "text",
        defaultValue: "Some Text",
      },
      variant: {
        type: "select",
        options: [
          {label: "Left Text", value: "leftText"},
          {label: "Right Text", value: "rightText"},
        ],
        defaultValue: "rightText",
      },
    },
  },
  stories: {
    "Left Text": {
      interactions: [
        {action: "expectText", value: "Sample Radio Fields - Left"},
        {action: "expectText", value: "Option 1"},
      ],
      render: () => <RadioFieldsLeftText />,
    },
    "Right Text": {
      interactions: [
        {action: "expectText", value: "Sample Radio Fields - Right"},
        {action: "expectText", value: "Option 1"},
      ],
      render: () => <RadioFieldsRightText />,
    },
  },
};
