import {DemoConfiguration} from "@config";
import {CustomIcons, IconDemo, IconSizes, IconStyles, SolidIcons} from "@stories/Icon.stories";
import {Icon} from "@terreno/ui";

export const IconConfiguration: DemoConfiguration = {
  usageExample: "import {Icon} from \"@terreno/ui\";\n\n<Icon />",
  name: "Icon",
  related: [],
  description:
    "Icons are used to visually communicate core actions or information to the user. They are used to represent a particular action or category of information.",
  category: "Foundation",
  component: Icon,
  status: {
    documentation: "ready",
    figma: "ready",
    figmaLink:
      "https://www.figma.com/embed?embed_host=share&url=https%3A%2F%2Fwww.figma.com%2Ffile%2FykXj5qjjtFjOYkAvTasu9r%2FFlourish-Health-Design-System%3Ftype%3Ddesign%26node-id%3D220%253A7719%26mode%3Ddesign%26t%3DiCiJI3xbrm6rrXPg-1",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  usage: {
    do: [],
    doNot: [],
  },
  a11yNotes: ["All icons must have accessibility labels"],
  interfaceName: "IconProps",
  props: {},
  demo: IconDemo,
  demoOptions: {
    size: "md",
    controls: {
      iconName: {
        type: "select",
        defaultValue: "circle-exclamation",
        options: [
          {label: "Circle Exclamation", value: "circle-exclamation"},
          {label: "Message", value: "message"},
          {label: "Ninja", value: "user-ninja"},
          {label: "Heart", value: "heart"},
        ],
      },
      type: {
        type: "select",
        defaultValue: "regular",
        options: [
          {label: "Regular", value: "regular"},
          {label: "Solid", value: "solid"},
        ],
      },
      color: {
        type: "select",
        defaultValue: "primary",
        options: [
          {label: "Primary", value: "primary"},
          {label: "Secondary", value: "secondary"},
          {label: "Secondary Light", value: "secondaryLight"},
          {label: "Secondary Dark", value: "secondaryDark"},
          {label: "Accent", value: "accent"},
          {label: "Error", value: "error"},
          {label: "Warning", value: "warning"},
          {label: "Success", value: "success"},
        ],
      },
      size: {
        type: "select",
        defaultValue: "md",
        options: [
          {label: "Extra Small", value: "xs"},
          {label: "Small", value: "sm"},
          {label: "Medium", value: "md"},
          {label: "Large", value: "lg"},
          {label: "Extra Large", value: "xl"},
          {label: "2XL", value: "2xl"},
        ],
      },
    },
  },
  stories: {
    SolidIcons: {
      interactions: [
        {action: "expectVisible", targetTestID: "solid-icons-heart"},
        {action: "expectVisible", targetTestID: "solid-icons-plus"},
        {action: "expectVisible", targetTestID: "solid-icons-pencil"},
      ],
      description: "",
      render: () => SolidIcons,
    },
    IconStyles: {
      interactions: [
        {action: "expectText", value: "Solid"},
        {action: "expectText", value: "Regular"},
      ],
      description: "",
      render: () => IconStyles,
    },
    IconSizes: {
      interactions: [
        {action: "expectVisible", targetTestID: "icon-sizes-xs-solid"},
        {action: "expectVisible", targetTestID: "icon-sizes-lg-regular"},
      ],
      description: "",
      render: () => IconSizes,
    },
    CustomIcons: {
      excludeReason:
        "axe serious aria-prohibited-attr: the custom \"Sparkle\" icon carries an aria-label on a div with no role (clickable Box and Pressable wrappers send `aria-role=\"button\"`, which react-native-web drops), so the label is prohibited",
      stability: "exclude",
      description:
        "Register custom icons (e.g. SVGs) via TerrenoProvider's `icons` prop and use them by name in Icon, Button, IconButton, and other icon-aware components.",
      render: () => CustomIcons,
    },
  },
};
