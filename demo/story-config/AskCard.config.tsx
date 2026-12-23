import type {DemoConfiguration} from "@config";
import {
  AskCardAnswered,
  AskCardConfirm,
  AskCardConfirmAnswered,
  AskCardConfirmDestructive,
  AskCardConfirmReadOnly,
  AskCardDemo,
  AskCardError,
  AskCardFiles,
  AskCardFilesAnswered,
  AskCardFilesError,
  AskCardForm,
  AskCardFormAnswered,
  AskCardFormError,
  AskCardMarkdown,
  AskCardMarkdownAnswered,
  AskCardMarkdownError,
  AskCardPickMany,
  AskCardRadio,
  AskCardReadOnly,
  AskCardSearchable,
} from "@stories/AskCard.stories";
import {AskCard} from "@terreno/ui";

export const AskCardConfiguration: DemoConfiguration = {
  a11yNotes: [
    "GPTChat moves focus to a pending ask so keyboard and screen reader users land on it.",
    "Every control is a labeled Button, RadioField, SelectField, MultiselectField, TextField, TextArea, DateTimeField, BooleanField, or MarkdownEditorField, so each answer is reachable by keyboard.",
    "A files ask picks with a labeled FilePickerButton, and each picked file has a Remove button named for the file.",
  ],
  additionalDocumentation: [],
  category: "Pattern",
  component: AskCard,
  demo: () => <AskCardDemo />,
  demoOptions: {size: "lg"},
  description:
    "A question an AI agent asks in the chat transcript. Pending asks show controls; answered asks collapse to a one-line summary. GPTChat renders it for messages with `ask`.",
  interfaceName: "AskCardProps",
  name: "AskCard",
  usageExample:
    'import {AskCard} from "@terreno/ui";\n\n<AskCard ask={message.ask} onSubmit={handleAskSubmit} />',
  props: {},
  related: [
    "AttachmentPreview",
    "Boolean field",
    "Date & Time field",
    "FilePickerButton",
    "GPTChat",
    "Markdown editor field",
    "Multiselect Field",
    "Radio field",
    "Select field",
    "Text area",
    "Text field",
  ],
  status: {
    android: "ready",
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    web: "ready",
  },
  stories: {
    Answered: {
      interactions: [
        {action: "expectText", value: "Answered, skipped, and cancelled"},
        {action: "expectText", value: "After an answer, skip, or cancel, the card"},
      ],
      description: "Answered, skipped, and cancelled asks as one-line summaries.",
      render: () => <AskCardAnswered />,
    },
    Confirm: {
      interactions: [
        {action: "expectText", value: "Send the weekly report to the team now?"},
        {action: "press", targetTestID: "demo-ask-card-confirm-button-approve"},
      ],
      description: "confirm: approve first in the primary style, deny last.",
      render: () => <AskCardConfirm />,
    },
    "Confirm answered": {
      interactions: [
        {action: "expectText", value: "Confirmed and declined"},
        {action: "expectText", value: "An answered confirm collapses to one line"},
      ],
      description: "Confirmed and declined confirm asks as one-line summaries.",
      render: () => <AskCardConfirmAnswered />,
    },
    "Confirm destructive": {
      interactions: [
        {action: "expectText", value: "Confirm a destructive action"},
        {action: "expectText", value: "confirm with destructive: the approve button"},
        {action: "expectRole", name: "Archive 12 chats", role: "button"},
      ],
      description: "confirm with destructive: the approve button uses the destructive style.",
      render: () => <AskCardConfirmDestructive />,
    },
    "Confirm read only": {
      interactions: [
        {action: "expectText", value: "Confirm, read only"},
        {action: "expectText", value: "Without onSubmit both confirm buttons are"},
        {action: "expectRole", name: "Archive 12 chats", role: "button"},
      ],
      description: "No onSubmit: both confirm buttons are disabled.",
      render: () => <AskCardConfirmReadOnly />,
    },
    Files: {
      interactions: [
        {action: "expectText", value: "Upload files"},
        {action: "expectText", value: "files opens the file picker with the ask's"},
        {action: "expectRole", name: "Choose files", role: "button"},
      ],
      description: "files: pick files of the accepted types and send them.",
      render: () => <AskCardFiles />,
    },
    "Files answered": {
      interactions: [
        {action: "expectText", value: "Sent and skipped files"},
        {action: "expectText", value: "A sent files answer names the files it sent."},
      ],
      description: "Sent and skipped files asks, naming the files sent.",
      render: () => <AskCardFilesAnswered />,
    },
    "Files error": {
      interactions: [
        {action: "expectText", value: "Files rejected by the server"},
        {action: "expectText", value: "The server checks each file's bytes and"},
        {action: "expectRole", name: "Choose files", role: "button"},
      ],
      description: "Server errors for a file whose bytes or owner do not match.",
      render: () => <AskCardFilesError />,
    },
    Form: {
      excludeReason:
        "axe serious aria-prohibited-attr: the form's choice options (\"Text message\", \"Phone call\") carries an aria-label on a div with no role (clickable Box and Pressable wrappers send `aria-role=\"button\"`, which react-native-web drops), so the label is prohibited",
      stability: "exclude",
      description: "form: typed fields filled in and submitted at once.",
      render: () => <AskCardForm />,
    },
    "Form answered": {
      interactions: [
        {action: "expectText", value: "Sent and skipped forms"},
        {action: "expectText", value: "A sent form counts the fields it filled in"},
      ],
      description: "Sent and skipped forms, with a label and value list under the summary.",
      render: () => <AskCardFormAnswered />,
    },
    "Form error": {
      excludeReason:
        "axe serious aria-prohibited-attr: the form's date field renders its \"Show calendar\" control as a clickable Box; Box sends `aria-role=\"button\"` (dropped by react-native-web) instead of a role, so its aria-label sits on a role-less div",
      stability: "exclude",
      description: "Server errors shown on the fields they name.",
      render: () => <AskCardFormError />,
    },
    Markdown: {
      interactions: [
        {action: "expectText", value: "Edit a draft"},
        {action: "expectText", value: "markdown opens a markdown editor on the"},
        {action: "expectRole", name: "Send it back", role: "button"},
      ],
      description: "markdown: edit the agent's draft in a markdown editor and send it back.",
      render: () => <AskCardMarkdown />,
    },
    "Markdown answered": {
      interactions: [
        {action: "expectText", value: "Approved, edited, and skipped drafts"},
        {action: "expectText", value: "An answered markdown ask says whether the"},
        {action: "expectRole", name: "Show all", role: "button"},
      ],
      description: "Approved, edited, and skipped drafts, with the sent text under the summary.",
      render: () => <AskCardMarkdownAnswered />,
    },
    "Markdown error": {
      interactions: [
        {action: "expectText", value: "Draft rejected by the server"},
        {action: "expectText", value: "A server error about the text shows under"},
        {action: "expectRole", name: "Send it back", role: "button"},
      ],
      description: "A server error about the draft's length under the editor.",
      render: () => <AskCardMarkdownError />,
    },
    "Pick many": {
      excludeReason:
        "axe serious aria-prohibited-attr: the checkbox options (\"Olives\", \"Peppers\") carries an aria-label on a div with no role (clickable Box and Pressable wrappers send `aria-role=\"button\"`, which react-native-web drops), so the label is prohibited",
      stability: "exclude",
      description: "select many with checkboxes, selection bounds, and an Other field.",
      render: () => <AskCardPickMany />,
    },
    "Radio options": {
      interactions: [
        {action: "expectText", value: "Radio options"},
        {action: "expectText", value: "Up to eight options render as radio buttons"},
        {action: "expectRole", name: "Use this region", role: "button"},
      ],
      description: "Four to eight options, or labels too long for buttons.",
      render: () => <AskCardRadio />,
    },
    "Read only": {
      interactions: [
        {action: "expectText", value: "Read only"},
        {action: "expectText", value: "Without onSubmit the card still shows the"},
        {action: "expectRole", name: "Team", role: "button"},
      ],
      description: "No onSubmit: buttons are disabled and radio and checkbox options show as plain text.",
      render: () => <AskCardReadOnly />,
    },
    "Searchable options": {
      interactions: [
        {action: "expectText", value: "Searchable options"},
        {action: "expectText", value: "More than eight options render as a"},
        {action: "expectRole", name: "Submit", role: "button"},
      ],
      description: "More than eight options.",
      render: () => <AskCardSearchable />,
    },
    "Server error": {
      interactions: [
        {action: "expectText", value: "Server error"},
        {action: "expectText", value: "Errors from the server, such as the fields"},
        {action: "expectRole", name: "Use this region", role: "button"},
      ],
      description: "Inline errors from a rejected answer.",
      render: () => <AskCardError />,
    },
  },
  usage: {
    do: [
      "Let GPTChat render asks: set `ask` on the tool-call message and pass `onAskSubmit`.",
      "Show server validation errors with `errors` (GPTChat: `askErrors`) so the user can fix the answer.",
      "Pass `resolveAskFiles` when the host has file storage, so files asks send uploads instead of data URLs.",
    ],
    doNot: [
      "Do not render your own buttons for an ask; the card picks buttons, radio, select, or checkboxes from the options.",
      "Do not take an irreversible action from a confirm until the answer is {confirmed: true}.",
      "Do not drop the answered card from the transcript; its summary records what the user chose.",
    ],
  },
};
