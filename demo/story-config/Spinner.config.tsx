import {DemoConfiguration} from "@config";
import {SpinnerDemo, SpinnerVariations} from "@stories/Spinner.stories";
import {Spinner} from "@terreno/ui";

export const SpinnerConfiguration: DemoConfiguration = {
  usageExample: "import {Spinner} from \"@terreno/ui\";\n\n<Spinner />",
  name: "Spinner",
  component: Spinner,
  related: ["Page"],
  description:
    "This is a microcomponent that’s used to indicate that the system is loading information. It can be used on a loading surface or on a button.",
  a11yNotes: [],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23982",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "SpinnerProps",
  usage: {
    do: [
      "Use the default colors.",
      "If extra emphasis is needed (and if it’s built) use the other colors.",
    ],
    doNot: ["Do not arbitrarily change the colors or sizing."],
  },
  props: {},
  demo: SpinnerDemo,
  demoOptions: {
    controls: {
      size: {
        type: "select",
        options: [
          {label: "Small", value: "sm"},
          {label: "Medium", value: "md"},
        ],
        defaultValue: "md",
      },
      color: {
        type: "select",
        options: [
          {label: "Secondary", value: "secondary"},
          {label: "Accent", value: "accent"},
          {label: "Light", value: "light"},
          {label: "Dark", value: "dark"},
        ],
        defaultValue: "secondary",
      },
    },
  },
  stories: {
    SpinnerVariations: {
      interactions: [
        {action: "expectRole", name: "Loading", role: "progressbar"},
      ],
      render: SpinnerVariations,
    },
  },
};
