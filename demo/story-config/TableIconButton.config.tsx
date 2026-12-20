import {DemoConfiguration} from "@config";
import {TableIconButtonDemo, TableIconButtonStates} from "@stories/TableIconButton.stories";
import {TableIconButton} from "@terreno/ui";

export const TableIconButtonConfiguration: DemoConfiguration = {
  usageExample: "import {TableIconButton} from \"@terreno/ui\";\n\n<TableIconButton />",
  name: "Table icon button",
  component: TableIconButton, // Replace with actual component reference
  related: ["Table"],
  description:
    "The table icon button is an interactive element that allows the user to edit record rows, open drawers, and close them.",
  a11yNotes: [],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24007",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "TableIconButtonProps",
  usage: {
    do: ["Use this component to interact with an entire row."],
    doNot: [
      "Do not use this component to edit a single data set. For example, only the birthday date of the record. Use the date field 'Edit' variant instead.",
    ],
  },
  props: {},
  demo: TableIconButtonDemo,
  demoOptions: {
    controls: {
      tableIconButtonName: {
        type: "select",
        options: [
          {label: "Edit", value: "edit"},
          {label: "Save and Close", value: "saveAndClose"},
          {label: "Insert", value: "insert"},
          {label: "Drawer Open", value: "drawerOpen"},
          {label: "Drawer Close", value: "drawerClose"},
        ],
        defaultValue: "edit",
      },
    },
  },
  stories: {
    States: {
      interactions: [
        {action: "expectText", value: "Edit"},
        {action: "expectText", value: "Save and Close"},
      ],
      render: TableIconButtonStates,
    },
  },
};
