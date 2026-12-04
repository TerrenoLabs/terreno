import {DemoConfiguration} from "@config";
import {
  TextFieldDemo,
  TextFieldDisabledDemo,
  TextFieldPasswordDemo,
  TextFieldPasswordNoToggleDemo,
  TextFieldWithErrorMsgDemo,
  TextFieldWithHelperTextDemo,
  TextFieldWithLabelDemo,
} from "@stories/TextField.stories";
import {TextField} from "@terreno/ui";

export const TextFieldConfiguration: DemoConfiguration = {
  usageExample: "import {TextField} from \"@terreno/ui\";\n\n<TextField />",
  name: "Text field",
  component: TextField, // Replace with actual component reference
  related: ["Text area"],
  description: "Use the text field to allow a user to input a single line of text.",
  a11yNotes: ["The user should be able to use tab to navigate between elements."],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23986",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "TextFieldProps",
  usage: {
    do: [
      "Use this component for shorter strings. For example, a name.",
      "If an error is returned, tell the user why.",
      "If the field is disabled, tell the user why.",
      'Use type="password" for secrets. It masks the value and adds a show/hide control.',
    ],
    doNot: [
      "Do not use this component if a larger string is allowed or expected. Instead, use Text area.",
    ],
  },
  props: {},
  demo: TextFieldWithHelperTextDemo,
  demoOptions: {},
  stories: {
    "Basic Text Field": {
      interactions: [
        {action: "type", targetTestID: "text-field-basic", value: "Hello"},
      ],
      render: TextFieldDemo,
    },
    "Text Field with Label": {
      interactions: [
        {action: "expectText", value: "Form field title"},
        {action: "type", targetTestID: "text-field-label", value: "Labelled"},
      ],
      render: TextFieldWithLabelDemo,
    },
    "Text Field with Helper Text": {
      interactions: [
        {action: "expectText", value: "Form field title"},
        {action: "type", targetTestID: "demo-text-field", value: "Typed value"},
      ],
      render: TextFieldWithHelperTextDemo,
    },
    "Text Field with Error Message": {
      interactions: [
        {action: "expectText", value: "Enter some text"},
        {action: "expectText", value: "Provide actionable information"},
      ],
      render: TextFieldWithErrorMsgDemo,
    },
    "Password Text Field": {
      interactions: [
        {action: "type", targetTestID: "demo-password-field", value: "hunter22"},
        {action: "press", targetTestID: "demo-password-field.visibility-toggle"},
        {action: "expectRole", name: "Hide password", role: "button"},
      ],
      render: TextFieldPasswordDemo,
    },
    "Password Text Field without Show/Hide": {
      interactions: [
        {action: "expectText", value: "Password"},
        {action: "expectText", value: "The value can never be revealed here."},
      ],
      render: TextFieldPasswordNoToggleDemo,
    },
    "Disabled Text Field": {
      interactions: [
        {action: "expectText", value: "Form field title"},
        {action: "expectText", value: "Tell the user why this is disabled."},
      ],
      render: TextFieldDisabledDemo,
    },
  },
};
