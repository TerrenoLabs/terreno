import {DemoConfiguration} from "@config";
import {
  AllButtonIconVariants,
  ConfirmationIconButton,
  IconButtonDemo,
  IconButtonSizes,
  IconButtonStates,
  IndicatorIconButton,
  LoadingIconButton,
  NavigationIconButton,
  ToolTipIconButton,
} from "@stories/IconButton.stories";
import {IconButton} from "@terreno/ui";

export const IconButtonConfiguration: DemoConfiguration = {
  usageExample: "import {IconButton} from \"@terreno/ui\";\n\n<IconButton />",
  name: "IconButton",
  component: IconButton,
  related: ["Button", "Icon"],
  description: "Icon buttons allow users to take actions and make choices with a single tap.",
  a11yNotes: [
    "Ensure that each IconButton has an appropriate accessibilityLabel that describes the action it performs.",
    "If the button has a confirmation dialog, indicate this with an appropriate accessibilityHint.",
    "When using icons, provide clear and consistent iconography that users can easily understand.",
  ],
  category: "Component",
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/design/ykXj5qjjtFjOYkAvTasu9r/Terreno-Design-System?node-id=1805-12627&t=J847q9JMSjR8oQmN-1",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [
    {name: "Icon Guidelines", link: "https://www.nngroup.com/articles/icon-guidelines/"},
  ],
  interfaceName: "IconButtonProps",
  usage: {
    do: [
      "Use to trigger an action or progression within a task or flow.",
      "Use concise, descriptive icons that are easily recognizable.",
      "Provide accessible labels that describe the button's action.",
    ],
    doNot: [
      "Do not use without an accessible label.",
      "Avoid using icons that are not easily recognizable or understood by users.",
    ],
  },
  props: {},
  demo: IconButtonDemo,
  demoOptions: {
    controls: {
      variant: {
        type: "select",
        defaultValue: "primary",
        options: [
          {label: "Primary", value: "primary"},
          {label: "Secondary", value: "secondary"},
          {label: "Muted", value: "muted"},
          {label: "Destructive", value: "destructive"},
          {label: "Ghost", value: "ghost"},
          {label: "Disabled", value: "disabled"},
        ],
      },
      state: {
        type: "select",
        defaultValue: "default",
        options: [
          {label: "Default", value: "default"},
          {label: "Active", value: "active"},
        ],
      },
      iconName: {
        type: "select",
        defaultValue: "plus",
        options: [
          {label: "Plus", value: "plus"},
          {label: "Check", value: "check"},
          {label: "Arrow", value: "arrow-down-short-wide"},
          {label: "Minus", value: "minus"},
          {label: "Close", value: "close"},
          {label: "Info", value: "info"},
          {label: "Trash", value: "trash"},
          {label: "Edit", value: "edit"},
          {label: "Download", value: "download"},
          {label: "Archive", value: "box-archive"},
        ],
      },
      withConfirmation: {
        type: "boolean",
        defaultValue: false,
      },
      size: {
        type: "select",
        defaultValue: "default",
        options: [
          {label: "Default", value: "default"},
          {label: "Small", value: "sm"},
        ],
      },
    },
  },
  stories: {
    Variants: {
      interactions: [
        {action: "expectText", value: "Primary"},
        {action: "expectText", value: "Secondary"},
      ],
      render: () => AllButtonIconVariants({}),
    },
    States: {
      interactions: [
        {action: "expectText", value: "Primary"},
        {action: "expectText", value: "Default"},
      ],
      render: () => IconButtonStates({}),
    },
    Sizes: {
      interactions: [
        {action: "expectText", value: "Default (32px)"},
        {action: "expectText", value: "Small (28px)"},
      ],
      render: () => IconButtonSizes({}),
    },
    Confirmation: {
      interactions: [
        {action: "press", targetTestID: "icon-button-confirmation"},
        {action: "expectText", value: "Confirm"},
      ],
      render: () => ConfirmationIconButton({}),
    },
    WithToolTip: {
      interactions: [
        {action: "press", targetTestID: "icon-button-tooltip-delete"},
      ],
      render: () => ToolTipIconButton({}),
    },
    Loading: {
      excludeReason:
        "axe serious aria-prohibited-attr: the loading IconButton (\"add item\") carries an aria-label on a div with no role (clickable Box and Pressable wrappers send `aria-role=\"button\"`, which react-native-web drops), so the label is prohibited",
      stability: "exclude",
      render: () => LoadingIconButton({}),
    },
    Indicator: {
      interactions: [
        {action: "expectVisible", targetTestID: "icon-button-indicator-primary"},
        {action: "press", targetTestID: "icon-button-indicator-primary"},
      ],
      render: () => IndicatorIconButton({}),
    },
    Navigation: {
      interactions: [
        {action: "expectVisible", targetTestID: "icon-button-navigation-home"},
        {action: "press", targetTestID: "icon-button-navigation-home"},
      ],
      render: () => NavigationIconButton({}),
    },
  },
};
