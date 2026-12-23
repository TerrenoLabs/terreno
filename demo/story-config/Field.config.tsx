import {DemoConfiguration} from "@config";
import {
  AddressFieldStory,
  BooleanFieldStory,
  // CurrencyFieldStory,
  CustomSelectFieldStory,
  DateAndTimeFieldStory,
  EmailTextFieldStory,
  FieldWithErrorStory,
  MultiselectFieldStory,
  NumberFieldStory,
  PasswordFieldStory,
  // PercentFieldStory,
  PhoneNumberFieldStory,
  SelectFieldStory,
  TextAreaFieldStory,
  TextFieldStory,
  URLFieldStory,
} from "@stories/Field.stories";
import {Field} from "@terreno/ui";

export const FieldConfiguration: DemoConfiguration = {
  usageExample: "import {Field} from \"@terreno/ui\";\n\n<Field />",
  name: "Field",
  component: Field,
  related: [],
  description:
    "A higher level component that wraps all input fields, allowing you to pass type and get the correct field.",
  a11yNotes: [],
  category: ["Pattern", "Form"],
  status: {
    documentation: "planned",
    figma: "notSupported",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "FieldProps",
  usage: {
    do: [],
    doNot: [],
  },
  props: {},
  demo: TextFieldStory,
  demoOptions: {},
  stories: {
    "Text Field": {
      interactions: [
        {action: "expectText", value: "Text Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: TextFieldStory,
    },
    "Boolean Field": {
      interactions: [
        {action: "expectText", value: "Boolean Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: BooleanFieldStory,
    },
    "Email Text Field": {
      interactions: [
        {action: "expectText", value: "Email Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: EmailTextFieldStory,
    },
    "Text Area Field": {
      interactions: [
        {action: "expectText", value: "TextArea Field"},
        {action: "expectText", value: "this is my placeholder"},
      ],
      render: TextAreaFieldStory,
    },
    "Number Field": {
      interactions: [
        {action: "expectText", value: "Number Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: NumberFieldStory,
    },
    // "Currency Field": {render: CurrencyFieldStory},
    // "Percent Field": {render: PercentFieldStory},
    "Select Field": {
      interactions: [
        {action: "expectText", value: "Select Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: SelectFieldStory,
    },
    "Password Field": {
      interactions: [
        {action: "expectText", value: "Password Field"},
        {action: "expectText", value: "Here's some help text"},
        {action: "expectRole", name: "Show password", role: "button"},
      ],
      render: PasswordFieldStory,
    },
    "Phone Number Field": {
      interactions: [
        {action: "expectText", value: "Phone Number Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: PhoneNumberFieldStory,
    },
    "URL Field": {
      interactions: [
        {action: "expectText", value: "URL Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: URLFieldStory,
    },
    "Date And Time Fields": {
      interactions: [
        {action: "expectText", value: "Date Time Field"},
        {action: "expectText", value: "Here's some help text"},
      ],
      render: DateAndTimeFieldStory,
    },
    "Multiselect Field": {
      excludeReason:
        "axe serious aria-prohibited-attr: the multiselect options (\"Option1\", \"Option2\") carries an aria-label on a div with no role (clickable Box and Pressable wrappers send `aria-role=\"button\"`, which react-native-web drops), so the label is prohibited",
      stability: "exclude",
      render: MultiselectFieldStory,
    },
    "Address Field": {
      interactions: [
        {action: "expectText", value: "Street Address"},
        {action: "expectText", value: "Apt, suite, etc"},
      ],
      render: AddressFieldStory,
    },
    "Custom Select Field": {
      interactions: [
        {action: "expectText", value: "Custom Select Field With Placeholder"},
        {action: "expectText", value: "Helper text goes here"},
      ],
      render: CustomSelectFieldStory,
    },
    "Field With Error Message": {
      interactions: [
        {action: "expectText", value: "Field with error"},
        {action: "expectText", value: "Only enter 1 character, enter 2 to see the"},
      ],
      render: FieldWithErrorStory,
    },
    // "Signature Field": {render: SignatureFieldStory},
  },
};
