import {DemoConfiguration} from "@config";
import {ModalDemo, Modals} from "@stories/Modal.stories";
import {Modal} from "@terreno/ui";

// TODO: might want to combine these two. They're different figma components, but the same for dev.
// export const InnerModalContentConfiguration: DemoConfiguration = { name: "Inner modal content",
// component: InnerModalContent, related: ["Modals"], description:
// "This component populates the interior of standard modals.
// This component uses the custom content block – see how to use that by clicking here.", a11yNotes:
// [], category: ["Layout", "Utility"], status: { documentation: "ready", figma: "ready", figmaLink: "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-23999",
// ios: "ready", android: "ready", web: "ready", }, additionalDocumentation: [], interfaceName:
// "InnerModalContentProps", usage: { do: [ "Use the right variant for the device you’re designing
// for (desktop, mobile).", "Center align your content when there’s 1-2 sentences;
// left align when there’s more. Longform content is easier to skim when it’s left aligned.", ],
// doNot: [ "Do not detach the instance in order to change the content. Instead,
// use the instance swap property to change out the custom content block.", ], }, props: {}, demo:
// (props) => <InnerModalContentDemo {...props} />, demoOptions: {}, stories: {},
// testMatrixDefaultProps: {}, };

export const ModalConfiguration: DemoConfiguration = {
  usageExample: "import {Modal} from \"@terreno/ui\";\n\n<Modal />",
  name: "Modal",
  component: Modal,
  related: ["ActionSheet", "SimpleContent"],
  description:
    "A Modal displays content that requires user interaction. Modals appear on a layer above the page and therefore block the content underneath, preventing users from interacting with anything else besides the Modal. Modal should be used to gather short bits of information from the user. Also known as dialog or prompt.",
  shortDescription:
    "A Modal displays content that requires user interaction. Modals appear on a layer above the page and therefore block the content underneath",
  a11yNotes: [
    "Modals should have labels so that they have a clear purpose when being read by a screen reader.",
    "accessibilityModalLabel allows us to update the spoken text for the heading prop and give it more context.",
  ],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r?node-id=4013-24000",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [{name: "NN/g article", link: "https://www.nngroup.com/articles/"}],
  interfaceName: "ModalProps",
  usage: {
    do: [
      "Interrupt users to get confirmation on a user-triggered action.",
      "Request minimal amounts of information.",
      "Capture the user’s full attention.",
      "Use the appropriate size for the appropriate device; desktop modals can be small, medium, or large, but mobile modals should always use the sheet style.",
    ],
    doNot: [
      "Don’t use this to request longform information; instead, use a separate page.",
      "On top of another modal.",
      "For an action that should NOT interrupt a user from their current work stream.",
    ],
  },
  props: {},
  demo: ModalDemo,
  demoOptions: {},
  stories: {
    Modals: {
      interactions: [
        {action: "press", targetTestID: "modal-demo-open-default"},
        {action: "expectText", value: "This is the text of the modal."},
        {action: "expectText", value: "Children inside the modal."},
      ],
      render: Modals,
    },
  },
};
