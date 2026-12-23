import {DemoConfiguration} from "@config";

import {DefaultDemo} from "../stories/DefaultDemo";
import {ThemeComponentStories, ThemeFieldStories, ThemeFontStories} from "../stories/Theme.stories";

export const ThemeConfiguration: DemoConfiguration = {
  usageExample: "import {Box} from \"@terreno/ui\";\n\n<Box />",
  name: "Theme",
  component: () => null,
  related: [],
  description: "Theme",
  a11yNotes: [""],
  category: "Foundation",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/file/ykXj5qjjtFjOYkAvTasu9r/Flourish-Health-Design-System?type=design&node-id=656%3A23358&mode=design&t=AKQ8wyFQBA4qC5eF-1",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "ThemeProps",
  usage: {
    do: [],
    doNot: [],
  },
  props: {},
  demo: DefaultDemo,
  demoOptions: {},
  stories: {
    ThemeFont: {
      interactions: [
        {action: "expectText", value: "This is a heading"},
        {action: "expectText", value: "This is some text in a new font"},
        {action: "expectRole", name: "Some Button Text", role: "button"},
      ],
      render: ThemeFontStories,
    },
    ThemeComponent: {
      interactions: [
        {action: "expectText", value: "Theme"},
        {action: "expectText", value: "Heading"},
        {action: "expectRole", name: "primary", role: "button"},
      ],
      render: ThemeComponentStories,
    },
    ThemeField: {
      interactions: [
        {action: "expectText", value: "Field theme"},
        {action: "expectText", value: "Text field"},
      ],
      render: ThemeFieldStories,
    },
  },
};
