import {DemoConfiguration} from "@config";
import {TableNumber} from "@terreno/ui";

import {TableNumberDemo} from "../stories/TableNumber.stories";

export const TableNumberConfiguration: DemoConfiguration = {
  usageExample: "import {TableNumber} from \"@terreno/ui\";\n\n<TableNumber />",
  name: "Table number",
  component: TableNumber, // Replace with actual component reference
  related: ["Table"],
  description:
    "Use this component to display a number on the table that’s NOT a date or a currency.",
  a11yNotes: [],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24006",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "TableNumberProps",
  usage: {
    do: ["Use this component to display a number."],
    doNot: ["Do not use this component for dates or currency."],
  },
  props: {},
  demo: TableNumberDemo,
  demoOptions: {},
  stories: {
    TableNumber: {
      interactions: [
        {action: "expectText", value: "$1.97"},
      ],
      render: TableNumberDemo,
    },
  },
};
