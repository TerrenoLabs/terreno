import type {DemoConfiguration} from "@config";
import {ShareArtifactModalDemo, ShareArtifactModalError} from "@stories/ArtifactViewer.stories";
import {ShareArtifactModal} from "@terreno/ui";

export const ShareArtifactModalConfiguration: DemoConfiguration = {
  usageExample: `import {ShareArtifactModal} from "@terreno/ui";

<ShareArtifactModal
  artifact={artifact}
  onDismiss={closeShare}
  onSave={({visibility, access}) => shareArtifact({id: artifact._id, visibility, access})}
  visible={isShareOpen}
/>`,
  a11yNotes: [
    "The email field and role picker are labelled \"Add people\" and \"Role\".",
    "Each Remove button is labelled \"Remove <email>\".",
    "A rejected save shows the server's error text in the modal.",
  ],
  additionalDocumentation: [],
  category: "Pattern",
  component: ShareArtifactModal,
  demo: () => <ShareArtifactModalDemo />,
  demoOptions: {size: "lg"},
  description:
    "Share an AI artifact: who can see it (workspace artifacts only), people added by email as Editor or Viewer, and Remove per person. ArtifactViewer opens it from Share.",
  interfaceName: "ShareArtifactModalProps",
  name: "ShareArtifactModal",
  props: {},
  related: ["ArtifactViewer", "Modal"],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  stories: {
    SaveError: {
      description: "The server rejects the save; the error shows inline and the modal stays open.",
      interactions: [{action: "expectRole", name: "Share", role: "button"}],
      render: () => <ShareArtifactModalError />,
    },
  },
  usage: {
    do: [
      "Throw the server error from onSave; the modal shows data.title (or message) and stays open.",
      "Leave organizationId and workspaceName unset for personal artifacts to hide the visibility choice.",
    ],
    doNot: ["Do not open it for non-owners; only owners and org admins can change sharing."],
  },
};
