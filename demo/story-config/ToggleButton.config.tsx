import type {DemoConfiguration} from "@config";
import {
  ToggleButtonControlled,
  ToggleButtonDemo,
  ToggleButtonStates,
  ToggleButtonIcon,
} from "@stories/ToggleButton.stories";
import {ToggleButton} from "@terreno/ui";

const TOGGLE_BUTTON_USAGE_EXAMPLE = `import {ToggleButton} from "@terreno/ui";

// Uncontrolled
<ToggleButton defaultValue={false} onChange={(isOn) => {}} text="Toggle" />

// Check while active, no icon while inactive (icons are off by default)
<ToggleButton showIcon text="Toggle" />

// Controlled
<ToggleButton onChange={setIsOn} text="Toggle" value={isOn} />`;

export const ToggleButtonConfiguration: DemoConfiguration = {
  name: "ToggleButton",
  component: ToggleButton,
  related: ["Button", "Segmented control", "CheckBox"],
  usageExample: TOGGLE_BUTTON_USAGE_EXAMPLE,
  description:
    "A small button that stays active until it is pressed again. Use it to turn a single option on or off.",
  a11yNotes: [
    "The pressed state is exposed to assistive technology as aria-pressed on web and as the selected accessibility state on iOS and Android, so it is not conveyed by color alone.",
    "Keep the label the same in both states. The pressed state, not the text, tells the user whether the option is on.",
    "Enter and Space activate the button on web. A disabled toggle ignores clicks and keyboard input.",
  ],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r/Terreno-Design-System?node-id=4103-547",
    ios: "inProgress",
    android: "inProgress",
    web: "ready",
  },
  interfaceName: "ToggleButtonProps",
  usage: {
    do: [
      "Use for a persistent on/off option, such as showing or hiding a filter.",
      "Keep the label stable between states.",
      "Use controlled mode when other UI depends on the state.",
    ],
    doNot: [
      "Do not use for a one-time action. Use Button instead.",
      "Do not use for choosing one of several options. Use SegmentedControl or RadioField instead.",
      "Do not rely on the icon alone. Keep the label the same in both states.",
    ],
  },
  props: {},
  demo: (props) => <ToggleButtonDemo {...props} />,
  demoOptions: {
    controls: {
      disabled: {type: "boolean", defaultValue: false},
      showIcon: {type: "boolean", defaultValue: false},
    },
  },
  stories: {
    States: {
      interactions: [
        {action: "expectText", value: "Initially inactive"},
        {action: "press", targetTestID: "toggle-button-inactive"},
      ],
      render: () => <ToggleButtonStates />,
    },
    Icon: {
      interactions: [
        {action: "expectText", value: "Icon on"},
        {action: "press", targetTestID: "toggle-button-with-icon"},
      ],
      render: () => <ToggleButtonIcon />,
    },
    Controlled: {
      interactions: [
        {action: "expectText", value: "Notifications are off."},
        {action: "press", targetTestID: "toggle-button-controlled"},
        {action: "expectText", value: "Notifications are on."},
      ],
      render: () => <ToggleButtonControlled />,
    },
  },
};
