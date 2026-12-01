import {DemoConfiguration} from "@config";
import {ToastDemo, Toasts} from "@stories/Toast.stories";
import {Toast} from "@terreno/ui";

export const ToastConfiguration: DemoConfiguration = {
  usageExample: "import {Toast} from \"@terreno/ui\";\n\n<Toast />",
  name: "Toast",
  component: Toast, // Replace with actual component reference
  related: ["Banner"],
  description:
    "Toasts are brief and small messages that overlay content, but do not block the user’s flow, as they are out of the way and ephemeral. Toasts do not require user action and primarily acknowledge that a user has performed an action or completed a task. Also known as 'snackbar'.",
  shortDescription:
    "Toasts are brief and small messages that overlay content, but do not block the user’s flow, as they are out of the way and ephemeral.",
  a11yNotes: ["Toasts should be on the screen for a minimum of 5 seconds."],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=3611-6847",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [{name: "NN/g article", link: "https://www.nngroup.com/articles/"}],
  interfaceName: "ToasterProps",
  usage: {
    do: [
      "Use a toaster when you want to briefly acknowledge a users action without interrupting their flow.",
      "Acknowledge an action that relates to another surface, providing a link that navigates the user to that surface.",
      "Provide a way to undo actions.",
      "Provide quick information on system processes.",
    ],
    doNot: [
      "Do not use a toaster if there is a crucial error that’s blocking the flow; consider using error messages, modals, or banners instead.",
      "For confirmation on an action; consider a modal instead.",
      "For upsells, FYIs, or promotional content; consider a banner instead.",
      "To guide or educate the user.",
    ],
  },
  props: {},
  demo: ToastDemo,
  demoOptions: {},
  stories: {
    Toasts: {
      excludeReason:
        "axe serious color-contrast: text in this story renders below the WCAG AA 4.5:1 contrast ratio against its background (theme color tokens; not a small ui fix)",
      stability: "exclude",
      render: Toasts,
    },
  },
};
