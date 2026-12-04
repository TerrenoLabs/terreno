import {DemoConfiguration} from "@config";
import {TableDateAnnotation, TableDateDemo} from "@stories/TableDate.stories";
import {TableDate} from "@terreno/ui";

export const TableDateConfiguration: DemoConfiguration = {
  usageExample: "import {TableDate} from \"@terreno/ui\";\n\n<TableDate />",
  name: "Table date",
  component: TableDate,
  related: ["Table"],
  description:
    "This field displays a date. There are two kinds, annotated and default. The annotated date shows an annotation - ex, '10 days ago'.",
  a11yNotes: [],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24002",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "TableDateProps",
  usage: {
    do: [
      "Use this field to display a date.",
      "Use the annotated version to display a date that has an immediacy relevancy (for example, a hospital visit that was 10 days ago).",
    ],
    doNot: [
      "Do not use the annotated version for recurring, immediately irrelevant dates. For example, birthdays.",
    ],
  },
  props: {},
  demo: TableDateDemo,
  demoOptions: {
    controls: {
      annotated: {
        type: "boolean",
        defaultValue: false,
      },
      isEditing: {
        type: "boolean",
        defaultValue: false,
      },
    },
  },
  stories: {
    Annotations: {
      interactions: [
        {action: "expectText", value: "Default"},
        {action: "expectText", value: "Annotated"},
      ],
      render: TableDateAnnotation,
    },
  },
};
