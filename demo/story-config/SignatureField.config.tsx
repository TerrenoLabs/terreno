import {DemoConfiguration} from "@config";
import {SignatureField} from "@terreno/ui";
import React from "react";

import {
  SignatureFieldDemo,
  SignatureFieldDemoCompleted,
  SignatureFieldDemoDisabled,
  SignatureFieldDemoWithError,
} from "../stories/SignatureField.stories";

export const SignatureFieldConfiguration: DemoConfiguration = {
  usageExample: "import {SignatureField} from \"@terreno/ui\";\n\n<SignatureField />",
  name: "Signature field",
  component: SignatureField,
  related: [],
  description: "The signature field allows a signature input from the user.",
  a11yNotes: [],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23998",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "SignatureFieldProps",
  usage: {
    do: ["Tell the user why an error has occurred.", "Tell the user why the field is disabled."],
    doNot: ["Do not disable the field or return an error without telling the user why."],
  },
  props: {},
  demo: SignatureFieldDemo,
  demoOptions: {},
  stories: {
    "Basic Signature Field": {
      interactions: [
        {action: "expectText", value: "Signature"},
        {action: "expectText", value: "Clear"},
      ],
      render: () => <SignatureFieldDemo />,
    },
    "Completed Signature Field": {
      interactions: [
        {action: "expectText", value: "Signature"},
      ],
      render: () => <SignatureFieldDemoCompleted />,
    },
    "Signature Field Disabled": {
      interactions: [
        {action: "expectText", value: "Complete form before signing"},
      ],
      render: () => <SignatureFieldDemoDisabled />,
    },
    "Error Signature Field": {
      interactions: [
        {action: "expectText", value: "Signature"},
        {action: "expectText", value: "Clear"},
      ],
      render: () => <SignatureFieldDemoWithError />,
    },
  },
};
