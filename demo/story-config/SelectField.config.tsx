import {DemoConfiguration} from "@config";
import {SelectFieldDemo, SelectFieldExamples, SelectFieldLongListDemo, SelectFieldSearchableDemo} from "@stories/SelectField.stories";
import {SelectField} from "@terreno/ui";
import React from "react";

export const SelectFieldConfiguration: DemoConfiguration = {
  usageExample: "import {SelectField} from \"@terreno/ui\";\n\n<SelectField />",
  name: "Select field",
  component: SelectField,
  related: ["Checkbox", "Radio field"],
  description:
    "Displays a list of options. Uses a custom dropdown with optional search on web and native (centered modal on Android).",
  a11yNotes: ["The list should be labeled so that screen readers know that the list is related."],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23990",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "SelectFieldProps",
  usage: {
    do: ["Present users with a list of options.", "Allow users to choose one option."],
    doNot: [
      "When more than 10 options are needed, consider using another component instead.",
      "If two or more choices are allowed, use the checkbox field.",
      "If fewer than 4 choices are needed, consider using a Radio field instead.",
    ],
  },
  props: {},
  demo: SelectFieldDemo,
  demoOptions: {
    controls: {
      withTitle: {
        type: "boolean",
        defaultValue: true,
      },
      withHelperText: {
        type: "boolean",
        defaultValue: false,
      },
      withErrorText: {
        type: "boolean",
        defaultValue: false,
      },
      disabled: {
        type: "boolean",
        defaultValue: false,
      },
      disableSearch: {
        type: "boolean",
        defaultValue: false,
        title: "Disable search",
      },
    },
  },
  stories: {
    "Select Field Examples": {
      excludeReason:
        "axe serious color-contrast: text in this story renders below the WCAG AA 4.5:1 contrast ratio against its background (theme color tokens; not a small ui fix)",
      stability: "exclude",
      render: SelectFieldExamples,
    },
    "Many options (150)": {
      interactions: [
        {action: "expectText", value: "options — open the menu to verify scrolling"},
        {action: "expectText", value: "Pick one of 150 options"},
      ],
      render: SelectFieldLongListDemo,
    },
    "Searchable dropdown": {
      interactions: [
        {action: "expectText", value: "Searchable"},
        {action: "expectText", value: "Pick a fruit"},
      ],
      render: () => <SelectFieldSearchableDemo />,
    },
  },
};
