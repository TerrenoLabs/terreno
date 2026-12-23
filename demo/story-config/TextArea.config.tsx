import {DemoConfiguration} from "@config";
import {TextAreaDisabled, TextAreaErrored, TextAreas, WithLabelTextArea} from "@stories/TextArea.stories";
import {TextArea} from "@terreno/ui";

export const TextAreaConfiguration: DemoConfiguration = {
  usageExample: "import {TextArea} from \"@terreno/ui\";\n\n<TextArea />",
  name: "Text area",
  component: TextArea, // Replace with actual component reference
  related: ["Text field"],
  description: "Use the text area form field to allow the user to enter multiple lines of text.",
  a11yNotes: ["The user should be able to use tab to navigate between elements."],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23987",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "TextAreaProps",
  usage: {
    do: [
      "Allow the user to enter multiple lines of text.",
      "Use this when longform text is allowed or needed.",
      "If an error is returned, tell the user why.",
      "If the field is disabled, tell the user why.",
    ],
    doNot: [
      "Do not use if the vast majority of inputs will be shorter strings. For example, a name.",
    ],
  },
  props: {},
  demo: TextAreas,
  demoOptions: {},
  stories: {
    TextArea: {
      interactions: [
        {action: "type", targetTestID: "text-area-basic", value: "A few words"},
      ],
      render: TextAreas,
    },
    WithLabelTextArea: {
      interactions: [
        {action: "expectText", value: "Enter a bunch of text"},
        {action: "expectText", value: "And some subtext"},
      ],
      render: WithLabelTextArea,
    },
    TextAreaDisabled: {
      interactions: [
        {action: "expectVisible", targetTestID: "text-area-disabled"},
      ],
      render: TextAreaDisabled,
    },
    TextAreaErrored: {
      interactions: [
        {action: "expectText", value: "Enter a bunch of text"},
        {action: "expectText", value: "There's been an error"},
      ],
      render: TextAreaErrored,
    },
  },
};
