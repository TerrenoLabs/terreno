import type {DemoConfiguration} from "@config";
import {RadioDemo, RadioSelected} from "@stories/Radio.stories";
import {Radio} from "@terreno/ui";

export const RadioConfiguration: DemoConfiguration = {
  usageExample: "import {Radio} from \"@terreno/ui\";\n\n<Radio />",
  a11yNotes: ["Selected and unselected states should remain distinguishable without color alone."],
  additionalDocumentation: [],
  category: ["Component", "Form"],
  component: Radio,
  demo: () => <RadioDemo />,
  demoOptions: {size: "md"},
  description: "Unlabeled radio glyph used inside RadioField.",
  interfaceName: "RadioProps",
  name: "Radio",
  props: {},
  related: ["Radio field"],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "ready",
    figmaLink: "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23976",
    ios: "ready",
    web: "ready",
  },
  stories: {
    Selected: {
      interactions: [
        {action: "expectText", value: "Selected only"},
      ],
      render: () => <RadioSelected />,
    },
  },
  usage: {
    do: ["Prefer RadioField when the control needs a label and group semantics."],
    doNot: ["Do not use the glyph alone when RadioField already covers the product pattern."],
  },
};
