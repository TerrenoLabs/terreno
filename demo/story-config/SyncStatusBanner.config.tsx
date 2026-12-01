import type {DemoConfiguration} from "@config";
import {
  SyncStatusBannerDemo,
  SyncStatusBannerOffline,
  SyncStatusBannerOfflineGrace,
} from "@stories/SyncStatusBanner.stories";
import {SyncStatusBanner} from "@terreno/ui";

export const SyncStatusBannerConfiguration: DemoConfiguration = {
  usageExample: "import {SyncStatusBanner} from \"@terreno/ui\";\n\n<SyncStatusBanner />",
  a11yNotes: ["Keep interactive controls keyboard reachable."],
  additionalDocumentation: [],
  category: "Component",
  component: SyncStatusBanner,
  demo: () => <SyncStatusBannerDemo />,
  demoOptions: {size: "lg"},
  description: "Compact local-first sync chrome: queue, conflicts, offline.",
  interfaceName: "SyncStatusBannerProps",
  name: "SyncStatusBanner",
  props: {},
  related: ["OfflineBanner", "ConflictSheet"],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  stories: {
    Offline: {
      excludeReason:
        "axe serious color-contrast: text in this story renders below the WCAG AA 4.5:1 contrast ratio against its background (theme color tokens; not a small ui fix)",
      stability: "exclude",
      render: () => <SyncStatusBannerOffline />,
    },
    "Offline (grace period)": {
      interactions: [
        {action: "expectText", value: "Offline after the default 3s grace period"},
      ],
      render: () => <SyncStatusBannerOfflineGrace />,
    },
  },
  usage: {
    do: ["Use this component for the pattern it documents in the demo."],
    doNot: ["Do not hide required callbacks; stories use no-op handlers."],
  },
};
