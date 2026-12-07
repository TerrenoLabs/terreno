import {DemoConfiguration} from "@config";
import {
  AiSuggestionAdded,
  AiSuggestionAllStates,
  AiSuggestionGenerating,
  AiSuggestionHidden,
  AiSuggestionMainDemo,
  AiSuggestionNotStarted,
  AiSuggestionReady,
} from "@stories/AiSuggestionBox.stories";
import {AiSuggestionBox} from "@terreno/ui";

export const AiSuggestionBoxConfiguration: DemoConfiguration = {
  usageExample: "import {AiSuggestionBox} from \"@terreno/ui\";\n\n<AiSuggestionBox />",
  name: "AI Suggestion Box",
  component: AiSuggestionBox,
  related: ["Text area", "Text field"],
  description:
    "An AI suggestion block that renders inside TextField or TextArea. Shows AI-generated content with feedback controls and add-to-note actions. Supports multiple states: not-started, generating, ready, added, and hidden. Hidden and added suggestions condense into a collapsed row that can be re-expanded with Show.",
  a11yNotes: [
    "Thumbs up and thumbs down buttons have accessibility labels.",
    "Show/Hide and Add to note buttons have accessibility roles.",
    "Collapsed state is pressable to expand.",
  ],
  category: "Component",
  status: {
    documentation: "inProgress",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/IkkIQgkXtNsMzJo549ELVF/AI-Notetaking?node-id=7096-1516",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "AiSuggestionBoxProps",
  usage: {
    do: [
      "Use inside a TextField or TextArea via the aiSuggestion prop.",
      "Provide an onAdd callback to handle inserting the suggestion into the field.",
      "Provide an onFeedback callback to capture thumbs up/down feedback.",
    ],
    doNot: [
      "Do not use outside of a text input context.",
      "Do not omit the text prop when status is 'ready' or 'added'.",
    ],
  },
  props: {},
  demo: AiSuggestionMainDemo,
  demoOptions: {},
  stories: {
    NotStarted: {
      interactions: [
        {action: "expectText", value: "Not Started"},
        {action: "expectText", value: "AI note will be generated once the session ends."},
      ],
      render: AiSuggestionNotStarted,
    },
    Generating: {
      interactions: [
        {action: "expectText", value: "Generating"},
        {action: "expectText", value: "AI note generation in progress..."},
      ],
      render: AiSuggestionGenerating,
    },
    Ready: {
      interactions: [
        {action: "expectText", value: "AI-generated note"},
        {action: "press", name: "Add to note", role: "button"},
        {action: "expectText", value: "AI-generated note added!"},
      ],
      render: AiSuggestionReady,
    },
    Added: {
      interactions: [
        {action: "expectText", value: "Added (collapsed, Show re-expands)"},
        {action: "expectText", value: "AI-generated note added!"},
        {action: "expectRole", name: "Show", role: "button"},
      ],
      render: AiSuggestionAdded,
    },
    Hidden: {
      interactions: [
        {action: "expectText", value: "AI-generated note (hidden)"},
        {action: "press", name: "Show", role: "button"},
        {action: "expectRole", name: "Hide", role: "button"},
      ],
      render: AiSuggestionHidden,
    },
    AllStates: {
      interactions: [
        {action: "expectText", value: "Not Started"},
        {action: "expectText", value: "AI note will be generated once the session ends."},
        {action: "expectRole", name: "Thumbs up", role: "checkbox"},
      ],
      render: AiSuggestionAllStates,
    },
  },
};
