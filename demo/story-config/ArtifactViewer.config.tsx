import type {DemoConfiguration} from "@config";
import {
  ArtifactViewerDemo,
  ArtifactViewerStates,
  ArtifactViewerSvg,
  ArtifactViewerViewOnly,
} from "@stories/ArtifactViewer.stories";
import {ArtifactViewer} from "@terreno/ui";

export const ArtifactViewerConfiguration: DemoConfiguration = {
  usageExample: `import {ArtifactViewer} from "@terreno/ui";

<ArtifactViewer
  artifact={artifact}
  onDownload={downloadVersion}
  onRevise={reviseArtifact}
  onSelectVersion={selectVersion}
  onShare={openShare}
  role="owner"
  versions={versions}
/>`,
  a11yNotes: [
    "Version, Download, Revise, and Share are buttons; versions are labelled \"Version <n>\".",
    "The image is labelled with the artifact name.",
  ],
  additionalDocumentation: [],
  category: "Pattern",
  component: ArtifactViewer,
  demo: () => <ArtifactViewerDemo />,
  demoOptions: {size: "lg"},
  description:
    "One named AI artifact: current image, version strip, what it was made from, and the actions the user's role allows.",
  interfaceName: "ArtifactViewerProps",
  name: "ArtifactViewer",
  props: {},
  related: ["GPTChat", "Image"],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  stories: {
    ViewOnly: {
      description: "A viewer sees Download only.",
      interactions: [
        {action: "expectText", value: "You can view only · Visible to everyone in Acme Studio"},
        {action: "expectRole", name: "Download", role: "button"},
      ],
      render: () => <ArtifactViewerViewOnly />,
    },
    Svg: {
      description: "An SVG artifact drawn with SvgFrame, for an editor.",
      interactions: [{action: "expectText", value: "Template: Badge"}],
      render: () => <ArtifactViewerSvg />,
    },
    States: {
      description: "Loading, and an artifact with no versions.",
      interactions: [{action: "expectText", value: "This artifact has no versions"}],
      render: () => <ArtifactViewerStates />,
    },
  },
  usage: {
    do: [
      "Pass the role the server resolved; the viewer hides Revise and Share to match it.",
      "Swap artifact.currentVersion in onSelectVersion to show another version.",
    ],
    doNot: ["Do not show Share to non-owners by passing onShare with role=\"owner\" for everyone."],
  },
};
