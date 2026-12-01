import type {DemoConfiguration} from "@config";
import {
  BlocksViewActions,
  BlocksViewChecklist,
  BlocksViewDemo,
  BlocksViewDisplay,
  BlocksViewGallery,
  BlocksViewInvalid,
  BlocksViewList,
} from "@stories/BlocksView.stories";
import {BlocksView} from "@terreno/ui";

export const BlocksViewConfiguration: DemoConfiguration = {
  a11yNotes: [
    "Headings, badges, and body text use the same components as the rest of the app, so screen readers read them as headings and text.",
    "Each checklist row is a checkbox labelled with the item text.",
    "Each gallery tile is labelled with its alt text, including a placeholder tile whose image did not load.",
    "Each list thumbnail is labelled with its alt text; titles and text are plain text read in order after it.",
  ],
  additionalDocumentation: [],
  category: "Pattern",
  component: BlocksView,
  demo: () => <BlocksViewDemo />,
  demoOptions: {size: "lg"},
  description:
    "Renders a whole-reply YAML document of Terreno components. An invalid document shows an error banner and keeps the raw text collapsed.",
  interfaceName: "BlocksViewProps",
  name: "BlocksView",
  props: {},
  related: ["Badge", "Card", "GPTChat", "Heading", "MarkdownView"],
  stories: {
    Actions: {
      excludeReason:
        "axe serious aria-prohibited-attr: chart point hit targets are clickable Boxes labelled \"<label>: <value>\"; Box sends `aria-role=\"button\"` (dropped by react-native-web) instead of a role, so each aria-label sits on a role-less div",
      stability: "exclude",
      description:
        "Segmented control switches the chart dataset. Reply and open buttons stay in the document.",
      render: () => <BlocksViewActions />,
    },
    Checklist: {
      interactions: [
        {action: "expectText", value: "Cooking checklist"},
        {action: "expectText", value: "Preheat the oven"},
        {action: "expectRole", name: "Preheat the oven", role: "checkbox"},
      ],
      description:
        "A cooking checklist with times and an n of m counter. Without a callback, ticks stay on the device.",
      render: () => <BlocksViewChecklist />,
    },
    Display: {
      excludeReason:
        "axe serious color-contrast: text in this story renders below the WCAG AA 4.5:1 contrast ratio against its background (theme color tokens; not a small ui fix)",
      stability: "exclude",
      description: "A warning callout, a receipt image, and invoice notes in an accordion.",
      render: () => <BlocksViewDisplay />,
    },
    Gallery: {
      excludeReason:
        "axe serious scrollable-region-focusable: a react-native-web ScrollView renders a scrollable div with no tabindex, so keyboard users cannot scroll it",
      stability: "exclude",
      description:
        "Three bundled food photos in one row of 4:3 tiles, then five in a three-column grid. Every src is a file: id that resolveImage turns into a bundled photo; one with no photo shows a placeholder. Narrow screens scroll the row sideways.",
      render: () => <BlocksViewGallery />,
    },
    Invalid: {
      interactions: [
        {action: "expectText", value: "blocks[0].color: \"color\" is not a field of"},
        {action: "expectText", value: "Raw document"},
      ],
      description: "An unknown field shows an error banner. The raw document stays collapsed.",
      render: () => <BlocksViewInvalid />,
    },
    List: {
      excludeReason:
        "axe serious scrollable-region-focusable: a react-native-web ScrollView renders a scrollable div with no tabindex, so keyboard users cannot scroll it",
      stability: "exclude",
      description:
        "The Sunday roast menu: each item has a 3:4 photo thumbnail loaded through resolveImage, small muted meta, a bold title, and muted text. An item without a photo keeps the thumbnail gutter, and an unresolved file id shows a placeholder.",
      render: () => <BlocksViewList />,
    },
    Layout: {
      excludeReason:
        "axe serious aria-prohibited-attr: chart point hit targets are clickable Boxes labelled \"<label>: <value>\"; Box sends `aria-role=\"button\"` (dropped by react-native-web) instead of a role, so each aria-label sits on a role-less div",
      stability: "exclude",
      description: "Heading, text, metrics in columns, and a card with a badge, context, and divider.",
      render: () => <BlocksViewDemo />,
    },
  },
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  usage: {
    do: [
      "Pass the assistant reply as document. A non-document becomes one text block.",
      "Keep columns to two through four children. They stack on small screens.",
    ],
    doNot: [
      "Render the raw YAML as the message when validation fails. Show the banner and keep the source collapsed.",
    ],
  },
  usageExample: 'import {BlocksView} from "@terreno/ui";\n\n<BlocksView document={reply} />',
};
