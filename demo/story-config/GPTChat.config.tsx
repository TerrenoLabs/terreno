import type {DemoConfiguration} from "@config";
import {
  GPTChatArtifacts,
  GPTChatBlocks,
  GPTChatDemo,
  GPTChatEmpty,
  GPTChatMascot,
  GPTChatNoHistory,
  GPTChatSteering,
  GPTChatStreaming,
  GPTChatToolRows,
  GPTChatTranscript,
} from "@stories/GPTChat.stories";
import {GPTChat} from "@terreno/ui";

export const GPTChatConfiguration: DemoConfiguration = {
  usageExample: "import {GPTChat} from \"@terreno/ui\";\n\n<GPTChat />",
  name: "GPTChat",
  component: GPTChat,
  related: ["AI Suggestion Box", "MarkdownView"],
  description:
    "Streaming chat surface for Terreno AI. This demo uses a static message list — it does not call a live backend.",
  a11yNotes: ["Chat history and message list should remain keyboard reachable."],
  category: "Pattern",
  status: {
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "GPTChatProps",
  usage: {
    do: [
      "Pass currentMessages and histories from your AI routes.",
      "Keep submit local or mocked in stories so the demo runs without an API.",
      "Pass mascot only when the app owns a character; omit it for the default empty chat.",
    ],
    doNot: ["Do not require a live model endpoint to render the component."],
  },
  props: {},
  demo: () => <GPTChatDemo />,
  demoOptions: {size: "lg"},
  stories: {
    Transcript: {
      excludeReason:
        "axe serious color-contrast, below WCAG AA 4.5:1: #ffffff on #0e9dcd (3.12:1) in \"Onboarding questions\"",
      stability: "exclude",
      description:
        "User bubbles, plain assistant text, one row per tool, and image actions beside ratings.",
      render: () => <GPTChatTranscript />,
    },
    Blocks: {
      excludeReason:
        "axe serious aria-prohibited-attr: chart point hit targets are clickable Boxes labelled \"<label>: <value>\"; Box sends `aria-role=\"button\"` (dropped by react-native-web) instead of a role, so each aria-label sits on a role-less div",
      stability: "exclude",
      description:
        "Assistant reply rendered as blocks: metrics, card, chart, table, and actions on the page.",
      render: () => <GPTChatBlocks />,
    },
    Empty: {
      interactions: [
        {action: "expectText", value: "Empty"},
        {action: "expectText", value: "No messages — suggested prompts only. No backend."},
        {action: "expectRole", name: "Send", role: "button"},
      ],
      description: "No messages, with suggested prompts.",
      render: () => <GPTChatEmpty />,
    },
    Mascot: {
      interactions: [
        {action: "expectText", value: "Mascot"},
        {action: "expectText", value: "Empty chat with a consumer-supplied mascot."},
      ],
      description: "Empty chat with a consumer-supplied mascot above suggested prompts.",
      render: () => <GPTChatMascot />,
    },
    NoHistory: {
      interactions: [
        {action: "expectText", value: "No history sidebar"},
        {action: "expectText", value: "`showHistory="},
      ],
      description: "History sidebar hidden with showHistory={false}, for narrow and phone layouts.",
      render: () => <GPTChatNoHistory />,
    },
    Streaming: {
      excludeReason:
        "axe serious color-contrast, below WCAG AA 4.5:1: #ffffff on #0e9dcd (3.12:1) in \"Onboarding questions\"",
      stability: "exclude",
      description: "Assistant reply in progress.",
      render: () => <GPTChatStreaming />,
    },
    Steering: {
      excludeReason:
        "axe serious color-contrast, below WCAG AA 4.5:1: #ffffff on #0e9dcd (3.12:1) in \"Onboarding questions\"",
      stability: "exclude",
      description:
        "Typing during a reply: queued messages above the composer, Send now, and a Stopped reply.",
      render: () => <GPTChatSteering />,
    },
    ToolRows: {
      interactions: [
        {action: "expectText", value: "Tool rows"},
        {action: "expectText", value: "Used skill house-style"},
        {action: "expectText", value: "Image limit reached for this turn"},
      ],
      description: "Tool rows labelled with toolLabel, including a failed tool result.",
      render: () => <GPTChatToolRows />,
    },
    Artifacts: {
      interactions: [
        {action: "expectText", value: "Artifacts"},
        {action: "expectText", value: "Bake sale poster"},
      ],
      description:
        "An artifact card in a reply. Pressing it opens ArtifactViewer in a side panel or a full-screen sheet.",
      render: () => <GPTChatArtifacts />,
    },
  },
};
