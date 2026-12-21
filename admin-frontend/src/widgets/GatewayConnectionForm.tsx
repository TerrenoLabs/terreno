import {Box, Button, Card, Heading, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";

/** An upstream MCP server an admin added from the console. The credential never leaves the server. */
export interface GatewayConnection {
  id: string;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
  hasCredential: boolean;
  toolCount: number;
  discoveredAt?: string;
  error?: string;
}

export interface GatewayConnectionInput {
  id?: string;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
  credential?: string;
}

interface GatewayConnectionFormProps {
  connection?: GatewayConnection;
  isSaving: boolean;
  error?: string;
  onCancel: () => void;
  onSubmit: (input: GatewayConnectionInput) => void;
}

const splitNames = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);

/** Add or edit one upstream MCP server. Saving lists its tools with the credential first. */
export const GatewayConnectionForm: React.FC<GatewayConnectionFormProps> = ({
  connection,
  isSaving,
  error,
  onCancel,
  onSubmit,
}) => {
  const [name, setName] = useState(connection?.name ?? "");
  const [url, setUrl] = useState(connection?.url ?? "");
  const [credential, setCredential] = useState("");
  const [prefix, setPrefix] = useState(connection?.prefix ?? "");
  const [readOnly, setReadOnly] = useState(connection?.readOnlyTools.join(", ") ?? "");
  const [exclude, setExclude] = useState(connection?.excludeTools.join(", ") ?? "");
  const isComplete = Boolean(name.trim() && url.trim() && (connection || credential.trim()));

  const submit = useCallback((): void => {
    if (!isComplete) {
      return;
    }
    onSubmit({
      ...(connection ? {id: connection.id} : {}),
      ...(credential.trim() ? {credential: credential.trim()} : {}),
      excludeTools: splitNames(exclude),
      name: name.trim(),
      prefix: prefix.trim(),
      readOnlyTools: splitNames(readOnly),
      url: url.trim(),
    });
  }, [connection, credential, exclude, isComplete, name, onSubmit, prefix, readOnly, url]);

  return (
    <Card testID="gateway-connection-form">
      <Box gap={3}>
        {connection && <Heading>{`Edit ${connection.name}`}</Heading>}
        <Text>
          Saving lists the server's tools with this credential. New tools start paused. Enable them
          and grant them to each app or service token.
        </Text>
        <TextField
          onChange={setName}
          testID="gateway-connection-name-input"
          title="Name"
          value={name}
        />
        <TextField
          helperText="The MCP endpoint, including its path. Use https (http only on localhost during development)."
          onChange={setUrl}
          testID="gateway-connection-url-input"
          title="Server URL"
          type="url"
          value={url}
        />
        <TextField
          helperText={
            connection
              ? "Leave blank to keep the stored credential. A new credential needs new consent from every app."
              : "Sent as a bearer token to the server. Stored encrypted and never shown again."
          }
          onChange={setCredential}
          testID="gateway-connection-credential-input"
          title="Server credential"
          type="password"
          value={credential}
        />
        <TextField
          helperText="Added to every tool name so names from different servers cannot collide."
          onChange={setPrefix}
          testID="gateway-connection-prefix-input"
          title="Tool prefix"
          value={prefix}
        />
        <TextField
          helperText="Remote tool names you verified cannot change data. Every other tool is a write."
          onChange={setReadOnly}
          testID="gateway-connection-readonly-input"
          title="Read-only tools"
          value={readOnly}
        />
        <TextField
          helperText="Remote tool names never offered, such as relays or command runners."
          onChange={setExclude}
          testID="gateway-connection-exclude-input"
          title="Excluded tools"
          value={exclude}
        />
        {error && (
          <Text color="error" testID="gateway-connection-error">
            {error}
          </Text>
        )}
        <Box direction="row" gap={2}>
          <Button
            disabled={!isComplete}
            loading={isSaving}
            onClick={submit}
            testID="gateway-connection-save-button"
            text={connection ? "Save server" : "Add server"}
          />
          <Button
            disabled={isSaving}
            onClick={onCancel}
            testID="gateway-connection-form-cancel"
            text="Cancel"
            variant="ghost"
          />
        </Box>
      </Box>
    </Card>
  );
};
