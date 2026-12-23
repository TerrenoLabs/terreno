import {Box, Button, Card, CheckBox, Heading, Icon, Spinner, Text, TextField} from "@terreno/ui";
import {DateTime} from "luxon";
import type React from "react";
import {useCallback, useEffect, useState} from "react";
import {Linking, Pressable} from "react-native";
import {AdminScreenPage} from "../AdminScreenPage";
import {asJsonBody} from "../adminRpc";
import {
  unwrapAdminEnvelope,
  useAdminRpc,
  useAdminRpcMutation,
  useAdminRpcQuery,
} from "../useAdminRpc";
import {
  describeChosenPrefix,
  type GatewayConnection,
  GatewayConnectionForm,
  type GatewayConnectionInput,
} from "./GatewayConnectionForm";

interface Policy {
  revision: number;
  enabledScopes: string[];
  tokens: {name: string; tokenId: string; userId: string}[];
  machines: Policy["apps"];
  ownerIds: string[];
  apps: {clientId: string; scopes: string[]}[];
  clients: {clientId: string; clientName?: string; redirectUris: string[]}[];
  catalog: {
    access: "read" | "write";
    label: string;
    scope: string;
    tools: string[];
    endpoint: string;
    connectionId?: string;
    description?: string;
  }[];
  /** Servers added from the console. Empty when connections are locked to deployment config. */
  connections?: GatewayConnection[];
  /** `config` when the host locks connections to deployment code or MCP_GATEWAY_CONNECTIONS. */
  connectionsMode?: "admin" | "config";
  /** Whether the server can encrypt credentials, so admins can add servers. */
  credentialStorage?: boolean;
}

/** A failed request's title and detail as one sentence, or "" when the server sent neither. */
const describeFailure = (failure: unknown): string => {
  const data = (failure as {data?: {detail?: string; title?: string}})?.data;
  const text = [data?.title, data?.detail]
    .filter(Boolean)
    .map((part) => String(part).replace(/[.\s]+$/, ""))
    .join(". ");
  return text ? `${text}.` : "";
};

/** How long the console waits for a sign-in before giving up, like the server's request TTL. */
const SIGN_IN_WAIT_MS = 10 * 60 * 1000;

/** Tools are grouped per console server, or per endpoint for servers from deployment config. */
const groupKey = (grant: Policy["catalog"][number]): string => grant.connectionId ?? grant.endpoint;

const labelIncludesTool = ({label, tools}: Policy["catalog"][number]): boolean =>
  tools.length === 1 && (label === tools[0] || label.endsWith(` · ${tools[0]}`));

interface ToolCheckboxProps {
  checked: boolean | "mixed";
  disabled: boolean;
  onPress: () => void;
  testID: string;
  children: React.ReactNode;
}

const ToolCheckbox: React.FC<ToolCheckboxProps> = ({
  checked,
  disabled,
  onPress,
  testID,
  children,
}) => {
  // React Native Web only maps Space to press automatically for button roles.
  const onKeyDown = useCallback(
    (event: {key: string; preventDefault: () => void}): void => {
      if (!disabled && event.key === " ") {
        event.preventDefault();
        onPress();
      }
    },
    [disabled, onPress]
  );
  return (
    <Pressable
      accessibilityState={{checked, disabled}}
      aria-checked={checked}
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      role="checkbox"
      {...({onKeyDown} as Record<string, unknown>)}
      testID={testID}
    >
      <Box alignItems="center" direction="row" gap={3} paddingY={2}>
        {checked === "mixed" ? (
          <Icon color="link" iconName="square-minus" size="md" />
        ) : (
          <CheckBox selected={checked} />
        )}
        {children}
      </Box>
    </Pressable>
  );
};

interface ServerActionsProps {
  server: GatewayConnection;
  /** False when the server has no credential key, so edits and refreshes cannot succeed. */
  canChange: boolean;
  disabled: boolean;
  onEdit: (connection: GatewayConnection) => void;
  onRefresh: (id: string) => void;
  onRemove: (id: string) => void;
  onSignIn: (connection: GatewayConnection) => void;
}

const ServerActions: React.FC<ServerActionsProps> = ({
  server,
  canChange,
  disabled,
  onEdit,
  onRefresh,
  onRemove,
  onSignIn,
}) => (
  <>
    {server.authType === "oauth" && server.error && (
      <Button
        disabled={disabled || !canChange}
        onClick={() => onSignIn(server)}
        testID={`gateway-connection-sign-in-again-${server.name}`}
        text="Sign in again"
      />
    )}
    <Button
      disabled={disabled || !canChange}
      onClick={() => onEdit(server)}
      testID={`gateway-connection-edit-server-${server.name}`}
      text="Edit server"
      variant="outline"
    />
    <Button
      disabled={disabled || !canChange}
      onClick={() => onRefresh(server.id)}
      testID={`gateway-connection-refresh-${server.name}`}
      text="Refresh tools"
      variant="ghost"
    />
    <Button
      confirmationText={`Remove ${server.name}? Every app and service token loses its tools.`}
      disabled={disabled}
      onClick={() => onRemove(server.id)}
      testID={`gateway-connection-remove-${server.name}`}
      text="Remove"
      variant="destructive"
      withConfirmation
    />
  </>
);

interface ConnectionToolsProps {
  policy: Policy;
  endpoint?: string;
  disabled: boolean;
  onEdit: (endpoint: string) => void;
  onChange: (policy: Policy) => void;
  onAddServer: () => void;
  onEditServer: (connection: GatewayConnection) => void;
  onRefreshServer: (id: string) => void;
  onRemoveServer: (id: string) => void;
  onSignInServer: (connection: GatewayConnection) => void;
}

const ConnectionTools: React.FC<ConnectionToolsProps> = ({
  policy,
  endpoint,
  disabled,
  onEdit,
  onChange,
  onAddServer,
  onEditServer,
  onRefreshServer,
  onRemoveServer,
  onSignInServer,
}) => {
  const connections = new Map<string, Policy["catalog"]>();
  for (const grant of policy.catalog) {
    const group = connections.get(groupKey(grant)) ?? [];
    group.push(grant);
    connections.set(groupKey(grant), group);
  }
  const servers = policy.connections ?? [];
  const serverFor = (key: string): GatewayConnection | undefined =>
    servers.find((server) => server.id === key);
  const isLocked = policy.connectionsMode === "config";
  const enabled = new Set(policy.enabledScopes);
  const tools = endpoint && connections.get(endpoint);
  const toggle = useCallback(
    (scopes: string[], checked: boolean): void => {
      const next = new Set(policy.enabledScopes);
      for (const scope of scopes) {
        if (checked) {
          next.delete(scope);
        } else {
          next.add(scope);
        }
      }
      onChange({...policy, enabledScopes: [...next]});
    },
    [policy, onChange]
  );

  if (!tools) {
    const unlisted = servers.filter((server) => !connections.has(server.id));
    return (
      <>
        <Text>
          Edit an MCP server to choose which tools are available to apps and service tokens.
        </Text>
        {isLocked ? (
          <Text testID="gateway-connections-locked">
            MCP servers on this gateway are set in deployment config and cannot be added or changed
            here. You can still enable, pause and grant their tools.
          </Text>
        ) : policy.credentialStorage === false ? (
          <Text testID="gateway-connections-no-key">
            Adding MCP servers needs MCP_GATEWAY_CREDENTIAL_KEY on the server so credentials are
            encrypted. Ask an engineer to set it.
          </Text>
        ) : (
          <Box direction="row">
            <Button
              disabled={disabled}
              iconName="plus"
              onClick={onAddServer}
              testID="gateway-connection-add-button"
              text="Add MCP server"
            />
          </Box>
        )}
        {!connections.size && !unlisted.length && <Text>No MCP servers configured.</Text>}
        {Array.from(connections, ([key, grants]) => {
          const server = serverFor(key);
          return (
            <Card key={key} testID={`gateway-connection-card-${server?.name ?? key}`}>
              <Box gap={3}>
                <Box gap={1}>
                  <Heading>{server?.name ?? key}</Heading>
                  {server && <Text color="secondaryDark">{server.url}</Text>}
                  <Text>
                    {grants.filter((grant) => enabled.has(grant.scope)).length} of {grants.length}{" "}
                    tools enabled{server ? "" : " · Deployment config"}
                  </Text>
                  {describeChosenPrefix(server) && (
                    <Text testID={`gateway-connection-prefix-note-${server?.name}`}>
                      {describeChosenPrefix(server)}
                    </Text>
                  )}
                  {server?.error && <Text color="error">{server.error}</Text>}
                </Box>
                <Box direction="row" gap={2} wrap>
                  <Button
                    onClick={() => onEdit(key)}
                    testID="gateway-connection-edit"
                    text="Edit tools"
                    variant="outline"
                  />
                  {server && !isLocked && (
                    <ServerActions
                      canChange={policy.credentialStorage !== false}
                      disabled={disabled}
                      onEdit={onEditServer}
                      onRefresh={onRefreshServer}
                      onRemove={onRemoveServer}
                      onSignIn={onSignInServer}
                      server={server}
                    />
                  )}
                </Box>
              </Box>
            </Card>
          );
        })}
        {!isLocked &&
          unlisted.map((server) => (
            <Card key={server.id} testID={`gateway-connection-card-${server.name}`}>
              <Box gap={3}>
                <Box gap={1}>
                  <Heading>{server.name}</Heading>
                  <Text color="secondaryDark">{server.url}</Text>
                  <Text color={server.error ? "error" : undefined}>
                    {server.error ?? "No tools offered."}
                  </Text>
                </Box>
                <Box direction="row" gap={2} wrap>
                  <ServerActions
                    canChange={policy.credentialStorage !== false}
                    disabled={disabled}
                    onEdit={onEditServer}
                    onRefresh={onRefreshServer}
                    onRemove={onRemoveServer}
                    onSignIn={onSignInServer}
                    server={server}
                  />
                </Box>
              </Box>
            </Card>
          ))}
      </>
    );
  }
  const count = tools.filter((tool) => enabled.has(tool.scope)).length;
  const all = count === tools.length;
  const writes = tools.filter((tool) => tool.access === "write").length;
  return (
    <>
      <Box gap={1}>
        <Heading>{serverFor(endpoint)?.name ?? endpoint}</Heading>
        <Text>
          {count} of {tools.length} tools enabled. Unchecking a tool pauses access for every app and
          service token.
        </Text>
      </Box>
      <Card>
        <Box gap={3}>
          <ToolCheckbox
            checked={count > 0 && !all ? "mixed" : all}
            disabled={disabled}
            onPress={() =>
              toggle(
                tools.map((tool) => tool.scope),
                all
              )
            }
            testID="gateway-connection-all"
          >
            <Box flex="shrink" gap={1}>
              <Text bold>All tools</Text>
              <Text color="secondaryDark">
                Select all current tools on this server, including {writes} with write access.
              </Text>
            </Box>
          </ToolCheckbox>
          {tools.map((tool) => {
            const checked = enabled.has(tool.scope);
            return (
              <ToolCheckbox
                checked={checked}
                disabled={disabled}
                key={tool.scope}
                onPress={() => toggle([tool.scope], checked)}
                testID={`gateway-connection-toggle-${tool.label}`}
              >
                <Box flex="grow" gap={1}>
                  <Text bold>{tool.tools[0]}</Text>
                  {!labelIncludesTool(tool) && <Text>{tool.label}</Text>}
                  {tool.description && <Text color="secondaryDark">{tool.description}</Text>}
                </Box>
                <Text bold>{tool.access === "write" ? "Write" : "Read only"}</Text>
              </ToolCheckbox>
            );
          })}
        </Box>
      </Card>
    </>
  );
};

const titles = {
  apps: "OAuth apps",
  connections: "Connections",
  machines: "Service tokens",
  owners: "Owners",
};
const GatewayScreen: React.FC<{view: keyof typeof titles}> = ({view}) => {
  const owners = view === "owners";
  const machine = view === "machines";
  const entryKey = machine ? "machines" : "apps";
  const rpc = useAdminRpc();
  const query = useAdminRpcQuery<Policy>({
    rpc,
    transformResponse: unwrapAdminEnvelope,
    url: "/mcp-gateway/policy",
  });
  const [save, {isLoading}] = useAdminRpcMutation(rpc);
  const [draft, setDraft] = useState<Policy>();
  const [endpoint, setEndpoint] = useState<string>();
  const edit = useCallback((address?: string): void => {
    setEndpoint(address);
    setDraft(undefined);
    setMessage("");
  }, []);
  const cancel = useCallback((): void => {
    if (!isLoading) {
      edit();
    }
  }, [edit, isLoading]);
  const [owner, setOwner] = useState("");
  const [message, setMessage] = useState("");
  const [serverForm, setServerForm] = useState<GatewayConnection | "new">();
  const [serverError, setServerError] = useState<string>();
  const runConnectionAction = useCallback(
    async (url: string, body: object, success: string): Promise<boolean> => {
      setMessage("");
      setServerError(undefined);
      try {
        await save({body: asJsonBody(body), method: "POST", url}).unwrap();
        setDraft(undefined);
        await query.refetch();
        setMessage(success);
        return true;
      } catch (failure: unknown) {
        const text = describeFailure(failure);
        setServerError(text || "Could not save the MCP server.");
        return false;
      }
    },
    [query, save]
  );
  const submitServer = useCallback(
    async (input: GatewayConnectionInput): Promise<void> => {
      if (await runConnectionAction("/mcp-gateway/saveConnection", input, "MCP server saved")) {
        setServerForm(undefined);
      }
    },
    [runConnectionAction]
  );
  const openServerForm = useCallback((connection?: GatewayConnection): void => {
    setServerError(undefined);
    setMessage("");
    setServerForm(connection ?? "new");
  }, []);
  const refreshServer = useCallback(
    (id: string): void => {
      void runConnectionAction("/mcp-gateway/refreshConnection", {id}, "Tools refreshed");
    },
    [runConnectionAction]
  );
  const removeServer = useCallback(
    (id: string): void => {
      void runConnectionAction("/mcp-gateway/deleteConnection", {id}, "MCP server removed");
    },
    [runConnectionAction]
  );
  // An OAuth sign-in the admin is finishing in another tab.
  const [signIn, setSignIn] = useState<{
    request: string;
    url: string;
    name: string;
    startedAt: number;
    isNew: boolean;
  }>();
  const openSignInPage = useCallback((): void => {
    if (signIn) {
      void Linking.openURL(signIn.url);
    }
  }, [signIn]);
  const startSignIn = useCallback(
    async (input: Omit<GatewayConnectionInput, "credential">): Promise<void> => {
      setMessage("");
      setServerError(undefined);
      try {
        const started = unwrapAdminEnvelope(
          await save({
            body: asJsonBody(input),
            method: "POST",
            url: "/mcp-gateway/startConnectionSignIn",
          }).unwrap()
        ) as {authorizationUrl: string; request: string};
        setSignIn({
          isNew: !input.id,
          name: input.name,
          request: started.request,
          startedAt: DateTime.now().toMillis(),
          url: started.authorizationUrl,
        });
        await Linking.openURL(started.authorizationUrl);
      } catch (failure: unknown) {
        const text = describeFailure(failure);
        setServerError(text || "Could not start the sign-in.");
      }
    },
    [save]
  );
  const signInServer = useCallback(
    (connection: GatewayConnection): void => {
      setServerForm(connection);
      void startSignIn({
        excludeTools: connection.excludeTools,
        id: connection.id,
        name: connection.name,
        prefix: connection.prefix,
        readOnlyTools: connection.readOnlyTools,
        url: connection.url,
      });
    },
    [startSignIn]
  );
  const cancelServerForm = useCallback((): void => {
    setSignIn(undefined);
    setServerForm(undefined);
  }, []);
  const {refetch} = query;
  // Poll the pending sign-in until the server's callback reports it connected or failed.
  useEffect(() => {
    if (!signIn) {
      return undefined;
    }
    let isActive = true;
    const check = async (): Promise<void> => {
      if (DateTime.now().toMillis() - signIn.startedAt > SIGN_IN_WAIT_MS) {
        setSignIn(undefined);
        setServerError("This sign-in expired. Start again.");
        return;
      }
      try {
        const status = unwrapAdminEnvelope(
          await rpc({
            body: asJsonBody({request: signIn.request}),
            method: "POST",
            url: "/mcp-gateway/connectionSignInStatus",
          })
        ) as {status: "pending" | "connected" | "failed"; message?: string};
        if (!isActive || status.status === "pending") {
          return;
        }
        setSignIn(undefined);
        if (status.status === "failed") {
          setServerError(status.message ?? "The sign-in did not finish.");
          return;
        }
        setServerForm(undefined);
        setDraft(undefined);
        await refetch();
        setMessage(
          signIn.isNew
            ? `Signed in to ${signIn.name}. Enable its tools, then grant them.`
            : `Signed in to ${signIn.name}. Its tools are paused until you enable and grant them again.`
        );
      } catch (error: unknown) {
        console.warn("Could not check the MCP server sign-in", error);
      }
    };
    const timer = setInterval(() => void check(), 2000);
    return (): void => {
      isActive = false;
      clearInterval(timer);
    };
  }, [refetch, rpc, signIn]);
  const policy = draft ?? query.data;
  const clients =
    (machine
      ? policy?.tokens.map(({name, tokenId, userId}) => ({
          details: [`User ID · ${userId}`],
          id: tokenId,
          name,
        }))
      : policy?.clients.map(({clientId, clientName, redirectUris}) => ({
          details: redirectUris,
          id: clientId,
          name: clientName ?? "Unnamed app",
        }))) ?? [];
  const update = useCallback((next: Policy): void => {
    setMessage("");
    setDraft(next);
  }, []);
  const submit = useCallback(async (): Promise<void> => {
    if (!draft) {
      return;
    }
    try {
      const {apps, ownerIds, revision, enabledScopes, machines} = draft;
      await save({
        body: asJsonBody({apps, enabledScopes, machines, ownerIds, revision}),
        method: "POST",
        url: "/mcp-gateway/savePolicy",
      }).unwrap();
      setDraft(undefined);
      await query.refetch();
      setEndpoint(undefined);
      setMessage("Changes saved");
    } catch {
      setMessage("Could not save. Check user IDs and reload to see the latest permissions.");
    }
  }, [draft, query, save]);
  const addOwner = useCallback((): void => {
    if (policy && owner.trim() && !policy.ownerIds.includes(owner.trim())) {
      update({...policy, ownerIds: [...policy.ownerIds, owner.trim()]});
      setOwner("");
    }
  }, [policy, owner, update]);
  const selectScopes = useCallback(
    (clientId: string, scopes: string[]): void => {
      if (!policy) {
        return;
      }
      const apps = policy[entryKey].filter((app) => app.clientId !== clientId);
      if (scopes.length) {
        apps.push({clientId, scopes});
      }
      update({...policy, [entryKey]: apps});
    },
    [policy, update, entryKey]
  );

  const enabled = policy?.enabledScopes ?? [];
  const writeCount =
    policy?.catalog.filter((item) => item.access === "write" && enabled.includes(item.scope))
      .length ?? 0;
  return (
    <AdminScreenPage
      onBack={endpoint ? cancel : undefined}
      scroll
      testID={`gateway-${view}-screen`}
      title={
        serverForm
          ? serverForm === "new"
            ? "Add MCP server"
            : "Edit MCP server"
          : endpoint
            ? "Edit connection"
            : titles[view]
      }
    >
      <Box gap={4} padding={4}>
        {query.isLoading ? (
          <Spinner testID="gateway-loading" />
        ) : query.error || !policy ? (
          <Text testID="gateway-load-error">
            Could not load gateway settings. Check your admin access.
          </Text>
        ) : (
          <>
            {owners ? (
              <>
                <Text>
                  Owners can connect an assistant and choose which approved permissions it gets.
                  Removing an owner blocks their access.
                </Text>
                <Card>
                  <Box gap={3}>
                    <TextField
                      helperText="Copy the ID from Users in the admin console."
                      onChange={setOwner}
                      testID="gateway-owner-input"
                      title="User ID"
                      value={owner}
                    />
                    <Button
                      disabled={!owner.trim() || isLoading}
                      onClick={addOwner}
                      testID="gateway-owner-add-button"
                      text="Add owner"
                    />
                  </Box>
                </Card>
                <Heading>Connection owners ({policy.ownerIds.length})</Heading>
                {!policy.ownerIds.length && (
                  <Text testID="gateway-owners-empty">No owners yet. Connections are blocked.</Text>
                )}
                {policy.ownerIds.map((id) => (
                  <Box alignItems="center" direction="row" justifyContent="between" key={id}>
                    <Text testID={`gateway-owner-${id}`}>{id}</Text>
                    <Button
                      disabled={isLoading}
                      onClick={() =>
                        update({...policy, ownerIds: policy.ownerIds.filter((item) => item !== id)})
                      }
                      testID={`gateway-owner-remove-${id}`}
                      text="Remove"
                      variant="outline"
                    />
                  </Box>
                ))}
              </>
            ) : view === "connections" && serverForm ? (
              <GatewayConnectionForm
                connection={serverForm === "new" ? undefined : serverForm}
                error={serverError}
                isSaving={isLoading}
                onCancel={cancelServerForm}
                onMethodChange={() => setServerError(undefined)}
                onOpenSignIn={openSignInPage}
                onSignIn={(input) => void startSignIn(input)}
                onSubmit={submitServer}
                signInUrl={signIn?.url}
              />
            ) : view === "connections" ? (
              <>
                {serverError && (
                  <Text color="error" testID="gateway-connection-error">
                    {serverError}
                  </Text>
                )}
                <ConnectionTools
                  disabled={isLoading || Boolean(draft && !endpoint)}
                  endpoint={endpoint}
                  onAddServer={() => openServerForm()}
                  onChange={update}
                  onEdit={edit}
                  onEditServer={openServerForm}
                  onRefreshServer={refreshServer}
                  onRemoveServer={removeServer}
                  onSignInServer={signInServer}
                  policy={policy}
                />
              </>
            ) : (
              <>
                <Text>
                  {machine
                    ? "Grant access to a specific service token. Its user must also be an owner. Verify both IDs before saving."
                    : "Choose the permissions each app can request. Owners can approve fewer. Verify the client ID and redirect address before allowing access."}
                </Text>
                {!clients.length && (
                  <Text>
                    {machine
                      ? "No service tokens available."
                      : "No apps registered. Start a connection from an MCP client to register it here."}
                  </Text>
                )}
                {clients.map((client) => {
                  const selected =
                    policy[entryKey].find((entry) => entry.clientId === client.id)?.scopes ?? [];
                  return (
                    <Card key={client.id}>
                      <Box gap={3}>
                        <Heading>{client.name}</Heading>
                        <Text>
                          {machine ? "Token ID" : "Client ID"} · {client.id}
                        </Text>
                        {client.details.map((detail) => (
                          <Text key={detail}>{detail}</Text>
                        ))}
                        <Text>
                          Select all currently enabled permissions ({enabled.length}), including{" "}
                          {writeCount} with write access. New tools require a new grant.
                        </Text>
                        <Box direction="row" gap={2}>
                          <Button
                            disabled={
                              isLoading || enabled.every((scope) => selected.includes(scope))
                            }
                            onClick={() =>
                              selectScopes(client.id, [...new Set([...selected, ...enabled])])
                            }
                            testID={`gateway-${view}-all-${client.id}`}
                            text="Pass all tools"
                            variant="outline"
                          />
                          <Button
                            disabled={isLoading || !selected.length}
                            onClick={() => selectScopes(client.id, [])}
                            testID={`gateway-${view}-clear-${client.id}`}
                            text="Clear permissions"
                            variant="ghost"
                          />
                        </Box>
                        {policy.catalog.map((grant) => {
                          const allowed = selected.includes(grant.scope);
                          return (
                            <Box gap={1} key={grant.scope}>
                              <Text>
                                {grant.label}
                                {labelIncludesTool(grant) ? "" : ` · ${grant.tools.join(", ")}`}
                              </Text>
                              {!policy.enabledScopes.includes(grant.scope) && (
                                <Text>Paused in Connections</Text>
                              )}
                              {grant.description && <Text>{grant.description}</Text>}
                              <Button
                                disabled={isLoading}
                                onClick={() =>
                                  selectScopes(
                                    client.id,
                                    allowed
                                      ? selected.filter((scope) => scope !== grant.scope)
                                      : [...selected, grant.scope]
                                  )
                                }
                                testID={`gateway-${view}-scope-${client.id}-${grant.label}`}
                                text={allowed ? "Allowed · Remove permission" : "Allow permission"}
                                variant={allowed ? "secondary" : "outline"}
                              />
                            </Box>
                          );
                        })}
                      </Box>
                    </Card>
                  );
                })}
              </>
            )}
            {message && <Text testID="gateway-message">{message}</Text>}
            {(view !== "connections" || (endpoint && !serverForm)) && (
              <Box direction="row" gap={2}>
                <Button
                  disabled={!draft}
                  loading={isLoading}
                  onClick={submit}
                  testID="gateway-save-button"
                  text="Save changes"
                />
                {endpoint && (
                  <Button
                    disabled={isLoading}
                    onClick={cancel}
                    testID="gateway-connection-cancel"
                    text="Cancel"
                    variant="ghost"
                  />
                )}
              </Box>
            )}
          </>
        )}
      </Box>
    </AdminScreenPage>
  );
};

export const GatewayOwners: React.FC = () => <GatewayScreen view="owners" />;
export const GatewayApps: React.FC = () => <GatewayScreen view="apps" />;

export const GatewayConnections: React.FC = () => <GatewayScreen view="connections" />;
export const GatewayMachines: React.FC = () => <GatewayScreen view="machines" />;
