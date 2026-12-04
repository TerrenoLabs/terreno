import {DemoConfiguration} from "@config";
import {
  DefaultControl,
  LargeControl,
  OverflowControl,
  ScrollingWithBadges,
  SegmentedControlDemo,
  WithBadges,
} from "@stories/SegmentedControl.stories";
import {SegmentedControl} from "@terreno/ui";

export const SegmentedControlConfiguration: DemoConfiguration = {
  usageExample: "import {SegmentedControl} from \"@terreno/ui\";\n\n<SegmentedControl />",
  name: "Segmented control",
  component: SegmentedControl,
  related: ["Button"],
  description:
    "SegmentedControl may be used to group multiple selections. The controls display the current state and related state. Create layout to convey a clear sense of information hierarchy. When a control is engaged, information below the control should also be updated. Also known as 'Toggle group'.",
  shortDescription:
    "SegmentedControl may be used to group multiple selections. The controls display the current state and related state. ",
  a11yNotes: [],
  category: ["Component", "Form"],
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24009",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "SegmentedControlProps",
  usage: {
    do: [
      "Use segmented control to separate groups of information into 'screens'.",
      "For mobile controls with more than 3 named screens, use the dot variant.",
    ],
    doNot: ["Do not use more than 3 named screens on mobile."],
  },
  props: {},
  demo: SegmentedControlDemo,
  demoOptions: {},
  stories: {
    Default: {
      interactions: [
        {action: "expectText", value: "Three"},
      ],
      render: DefaultControl,
    },
    Large: {
      interactions: [
        {action: "expectText", value: "Three"},
      ],
      render: LargeControl,
    },
    Overflow: {
      interactions: [
        {action: "expectText", value: "Three Four Five Six Seven"},
      ],
      render: OverflowControl,
    },
    WithBadges: {
      interactions: [
        {action: "expectText", value: "Inbox"},
        {action: "expectText", value: "Sent"},
      ],
      render: WithBadges,
    },
    ScrollingWithBadges: {
      interactions: [
        {action: "expectText", value: "Inbox"},
        {action: "expectText", value: "Sent"},
      ],
      render: ScrollingWithBadges,
    },
  },
};
