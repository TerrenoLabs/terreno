import {DemoConfiguration} from "@config";
import {Pagination} from "@terreno/ui";

import {PaginationDemo, PaginationMoreStory, PaginationStory} from "../stories/Pagination.stories";

export const PaginationConfiguration: DemoConfiguration = {
  usageExample: "import {Pagination} from \"@terreno/ui\";\n\n<Pagination />",
  name: "Pagination",
  component: Pagination,
  related: ["DataTable"],
  description:
    "Break large sets of content into smaller, manageable pages. Used primarily in the staff portal to parse large tables.",
  a11yNotes: ["The tappable area of each pagination item should fit within a 44pt square."],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24018",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [
    {name: "Medium article: 'Pagination do’s & don’ts'", link: "https://medium.com/"},
  ],
  interfaceName: "PaginationProps",
  usage: {
    do: [
      "Use pagination to reduce the resources required when loading data.",
      "Split information across multiple pages.",
    ],
    doNot: ["Use pagination if only one page is needed."],
  },
  props: {},
  demo: PaginationDemo,
  demoOptions: {
    controls: {
      totalPages: {type: "number", defaultValue: 5},
    },
  },
  stories: {
    PaginationSizes: {
      interactions: [
        {action: "expectVisible", targetTestID: "pagination-sizes"},
      ],
      render: PaginationStory,
    },
    PaginationMore: {
      interactions: [
        {action: "expectVisible", targetTestID: "pagination-more"},
        {action: "expectText", value: "10"},
      ],
      render: PaginationMoreStory,
    },
  },
};
