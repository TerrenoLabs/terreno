import {Box, Button, Card, Heading, SelectField, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";

/** An upstream MCP server an admin added from the console. The credential never leaves the server. */
export interface GatewayConnection {
  id: string;
  name: string;
  url: string;
  /** The prefix an admin typed; blank lets the gateway choose one when names clash. */
  prefix: string;
  /** The prefix the gateway serves this server's tools under. */
  toolPrefix?: string;
  /** Tools another server already served when the gateway chose `toolPrefix`. */
  prefixClashes?: GatewayToolClash[];
  readOnlyTools: string[];
  excludeTools: string[];
  hasCredential: boolean;
  /** `oauth` when the gateway signed in to the server, `token` for a pasted access token. */
  authType?: "token" | "oauth";
  toolCount: number;
  discoveredAt?: string;
  error?: string;
}

/** A tool name a server shared with another server. */
export interface GatewayToolClash {
  tool: string;
  server: string;
}

/** Why the gateway prefixed a server's tools, or undefined when an admin chose the prefix or none applies. */
export const describeChosenPrefix = (
  connection: Pick<GatewayConnection, "prefix" | "toolPrefix" | "prefixClashes"> | undefined
): string | undefined => {
  if (!connection?.toolPrefix || connection.prefix) {
    return undefined;
  }
  const clashes = connection.prefixClashes ?? [];
  const shown = clashes.slice(0, 3).map(({tool, server}) => `${tool} (${server})`);
  const more = clashes.length - shown.length;
  const names = more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
  return names
    ? `Tool names start with ${connection.toolPrefix} because another server already has ${names}.`
    : `Tool names start with ${connection.toolPrefix}.`;
};

export interface GatewayConnectionInput {
  id?: string;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
  credential?: string;
}

type SignInMethod = "oauth" | "token";

const SIGN_IN_OPTIONS = [
  {label: "Sign in to the server", value: "oauth"},
  {label: "Access token", value: "token"},
];

interface GatewayConnectionFormProps {
  connection?: GatewayConnection;
  isSaving: boolean;
  error?: string;
  /** Set while the admin finishes signing in to the server in another tab. */
  signInUrl?: string;
  onCancel: () => void;
  onSubmit: (input: GatewayConnectionInput) => void;
  /** Start an OAuth sign-in to the server with these fields. */
  onSignIn: (input: Omit<GatewayConnectionInput, "credential">) => void;
  /** Open the server's sign-in page again, for when the browser blocked the new tab. */
  onOpenSignIn?: () => void;
  /** Called when the admin switches how the gateway signs in, so a stale error can clear. */
  onMethodChange?: () => void;
}

const splitNames = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);

/**
 * Add or edit one upstream MCP server. The gateway either signs in to the server (OAuth) or uses
 * a pasted access token; either way it lists the server's tools before saving.
 */
export const GatewayConnectionForm: React.FC<GatewayConnectionFormProps> = ({
  connection,
  isSaving,
  error,
  signInUrl,
  onCancel,
  onSubmit,
  onSignIn,
  onOpenSignIn,
  onMethodChange,
}) => {
  const [name, setName] = useState(connection?.name ?? "");
  const [url, setUrl] = useState(connection?.url ?? "");
  const [method, setMethod] = useState<SignInMethod>(
    connection && connection.authType !== "oauth" ? "token" : "oauth"
  );
  const [credential, setCredential] = useState("");
  const [prefix, setPrefix] = useState(connection?.prefix ?? "");
  const chosenPrefix = describeChosenPrefix(connection);
  const [readOnly, setReadOnly] = useState(connection?.readOnlyTools.join(", ") ?? "");
  const [exclude, setExclude] = useState(connection?.excludeTools.join(", ") ?? "");
  const isOAuth = method === "oauth";
  // Saving without a new sign-in or token keeps what the server already has.
  const keepsCredential =
    Boolean(connection) && (connection?.authType ?? "token") === (isOAuth ? "oauth" : "token");
  const isComplete = Boolean(
    name.trim() && url.trim() && (isOAuth || keepsCredential || credential.trim())
  );
  const isWaiting = Boolean(signInUrl);

  const fields = useCallback(
    (): Omit<GatewayConnectionInput, "credential"> => ({
      ...(connection ? {id: connection.id} : {}),
      excludeTools: splitNames(exclude),
      name: name.trim(),
      prefix: prefix.trim(),
      readOnlyTools: splitNames(readOnly),
      url: url.trim(),
    }),
    [connection, exclude, name, prefix, readOnly, url]
  );
  const submit = useCallback((): void => {
    if (!isComplete) {
      return;
    }
    onSubmit({
      ...fields(),
      ...(!isOAuth && credential.trim() ? {credential: credential.trim()} : {}),
    });
  }, [credential, fields, isComplete, isOAuth, onSubmit]);
  const signIn = useCallback((): void => {
    if (!isComplete) {
      return;
    }
    onSignIn(fields());
  }, [fields, isComplete, onSignIn]);

  return (
    <Card testID="gateway-connection-form">
      <Box gap={3}>
        {connection && <Heading>{`Edit ${connection.name}`}</Heading>}
        <Text>
          The gateway lists the server's tools before saving. New tools start paused. Enable them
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
        <SelectField
          helperText={
            isOAuth
              ? keepsCredential
                ? "Signing in again pauses this server's tools until you enable and grant them again, since you may sign in as another account."
                : "Opens the server's sign-in page. The gateway then calls the server as the account you sign in with, for every app and service token you grant its tools."
              : "For servers without a sign-in page, or a service account's token."
          }
          onChange={(value) => {
            setMethod(value === "token" ? "token" : "oauth");
            onMethodChange?.();
          }}
          options={SIGN_IN_OPTIONS}
          requireValue
          testID="gateway-connection-method-select"
          title="How the gateway signs in"
          value={method}
        />
        {!isOAuth && (
          <TextField
            helperText={
              keepsCredential
                ? "Leave blank to keep the stored token. A new token needs new consent from every app."
                : "Sent as a bearer token to the server. Stored encrypted and never shown again."
            }
            onChange={setCredential}
            testID="gateway-connection-credential-input"
            title="Access token"
            type="password"
            value={credential}
          />
        )}
        <TextField
          helperText={
            chosenPrefix
              ? `${chosenPrefix} Type a prefix to use another.`
              : "Leave blank to add the server name only when another server already has one of these tool names."
          }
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
        {isWaiting && (
          <Box gap={2} testID="gateway-connection-sign-in-pending">
            <Text>
              Finish signing in on the tab that opened. This page updates when you are done.
            </Text>
            {onOpenSignIn && (
              <Box direction="row">
                <Button
                  onClick={onOpenSignIn}
                  testID="gateway-connection-open-sign-in"
                  text="Open the sign-in page"
                  variant="outline"
                />
              </Box>
            )}
          </Box>
        )}
        <Box direction="row" gap={2} wrap>
          {isOAuth && keepsCredential && (
            <Button
              disabled={!isComplete || isWaiting}
              loading={isSaving}
              onClick={submit}
              testID="gateway-connection-save-button"
              text="Save server"
            />
          )}
          {isOAuth ? (
            <Button
              disabled={!isComplete || isWaiting}
              loading={isSaving && !keepsCredential}
              onClick={signIn}
              testID="gateway-connection-sign-in-button"
              text={keepsCredential ? "Sign in again" : "Sign in"}
              variant={keepsCredential ? "outline" : "primary"}
            />
          ) : (
            <Button
              disabled={!isComplete}
              loading={isSaving}
              onClick={submit}
              testID="gateway-connection-save-button"
              text={connection ? "Save server" : "Add server"}
            />
          )}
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
