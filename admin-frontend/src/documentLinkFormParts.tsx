import {Box, Button, SelectField, Text, TextField, Unifier} from "@terreno/ui";
import React from "react";
import {Pressable} from "react-native";

const EXPIRY_OPTIONS = [
  {label: "1 day", value: "24"},
  {label: "7 days", value: "168"},
  {label: "30 days", value: "720"},
];
export const DEFAULT_EXPIRY_HOURS = "168";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const isValidEmail = (value: string): boolean => EMAIL_PATTERN.test(value.trim());

/** Reads the HTTP status and title off an RTK-style or fetch-style error. */
export const readLinkError = (error: unknown): {status?: number; title?: string} => {
  const {status, data} = (error ?? {}) as {status?: number; data?: {title?: string}};
  return {status, title: data?.title};
};

interface LabeledCheckboxProps {
  label: string;
  onChange: (value: boolean) => void;
  testID: string;
  value: boolean;
}

export const LabeledCheckbox: React.FC<LabeledCheckboxProps> = ({
  label,
  onChange,
  testID,
  value,
}) => (
  <Pressable
    accessibilityLabel={label}
    accessibilityRole="checkbox"
    accessibilityState={{checked: value}}
    onPress={() => onChange(!value)}
    style={{alignItems: "center", flexDirection: "row", gap: 8}}
    testID={testID}
  >
    <Box
      alignItems="center"
      border="default"
      height={18}
      justifyContent="center"
      rounding="sm"
      width={18}
    >
      {value ? <Text bold>✓</Text> : null}
    </Box>
    <Text>{label}</Text>
  </Pressable>
);

interface LinkResultProps {
  emailWarning?: string | null;
  copyTestID: string;
  linkTestID: string;
  url: string;
}

/** The created-link state: the URL and a Copy button. */
export const LinkResult: React.FC<LinkResultProps> = ({
  copyTestID,
  emailWarning,
  linkTestID,
  url,
}) => {
  const [copied, setCopied] = React.useState(false);
  return (
    <Box gap={2}>
      <Text>Link created. It is shown only once, so copy it now.</Text>
      {emailWarning ? (
        <Text color="error" testID={`${linkTestID}-email-warning`}>
          {emailWarning} Copy the link and send it yourself.
        </Text>
      ) : null}
      <Box testID={linkTestID}>
        <Text>{url}</Text>
      </Box>
      <Button
        iconName="copy"
        onClick={() => {
          Unifier.utils.copyToClipboard(url);
          setCopied(true);
        }}
        testID={copyTestID}
        text={copied ? "Copied" : "Copy"}
        variant="secondary"
      />
    </Box>
  );
};

interface SharedFieldsProps {
  disabled: boolean;
  expiry: string;
  note: string;
  onExpiry: (value: string) => void;
  onNote: (value: string) => void;
  onRecipient: (value: string) => void;
  onSendEmail: (value: boolean) => void;
  prefix: "share" | "request";
  recipient: string;
  sendEmail: boolean;
}

/** Fields both forms have: recipient, expiry, email toggle and note. */
export const SharedFields: React.FC<SharedFieldsProps> = ({
  disabled,
  expiry,
  note,
  onExpiry,
  onNote,
  onRecipient,
  onSendEmail,
  prefix,
  recipient,
  sendEmail,
}) => (
  <>
    <TextField
      disabled={disabled}
      onChange={onRecipient}
      testID={`${prefix}-email-input`}
      title={prefix === "share" ? "Recipient email" : "From (email)"}
      type="email"
      value={recipient}
    />
    <Box testID={`${prefix}-expiry-select`}>
      <SelectField
        disabled={disabled}
        onChange={onExpiry}
        options={EXPIRY_OPTIONS}
        requireValue
        title="Link expires"
        value={expiry}
      />
    </Box>
    <LabeledCheckbox
      label="Email the link"
      onChange={onSendEmail}
      testID={`${prefix}-send-email-checkbox`}
      value={sendEmail}
    />
    <TextField
      disabled={disabled}
      multiline
      onChange={onNote}
      testID={`${prefix}-note-input`}
      title="Note (shown after the code)"
      value={note}
    />
  </>
);
