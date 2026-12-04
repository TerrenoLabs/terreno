import {DemoConfiguration} from "@config";
import {DefaultDemo} from "@stories/DefaultDemo";
import {DrawerStory} from "@stories/SideDrawer.stories";
import {SideDrawer} from "@terreno/ui";
import React from "react";

export const SideDrawerConfiguration: DemoConfiguration = {
  usageExample: "import {SideDrawer} from \"@terreno/ui\";\n\n<SideDrawer />",
  name: "Side drawer",
  component: SideDrawer,
  related: ["Modal"],
  description:
    "Side drawers function like the Material navigation drawer. They open up a surface that allows the system to display information, navigation, or other content.",
  a11yNotes: [
    "If an element opens a side drawer, users should be able to click space/enter to do so.",
  ],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24017",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "SideDrawerProps",
  usage: {
    do: [
      "Use side drawer to display information from a table record row.",
      "Use side drawer to show non-critical information.",
    ],
    doNot: ["Do not use side drawer to show information that’s critical to a task or flow."],
  },
  props: {},
  demo: DefaultDemo,
  demoOptions: {},
  stories: {
    Left: {
      interactions: [
        {action: "press", name: "Open drawer", role: "button"},
        {action: "expectText", value: "Drawer Heading"},
      ],
      render: () => <DrawerStory position="left" />,
    },
    Right: {
      interactions: [
        {action: "press", name: "Open drawer", role: "button"},
        {action: "expectText", value: "Drawer Heading"},
      ],
      render: () => <DrawerStory position="right" />,
    },
  },
};
