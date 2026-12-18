import {Box, Button, Card, CheckBox, Heading, Icon, Spinner, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";
import {Pressable} from "react-native";
import {AdminScreenPage} from "../AdminScreenPage";
import {asJsonBody} from "../adminRpc";
import {
  unwrapAdminEnvelope,
  useAdminRpc,
  useAdminRpcMutation,
  useAdminRpcQuery,
} from "../useAdminRpc";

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
    description?: string;
  }[];
}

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

interface ConnectionToolsProps {
  policy: Policy;
  endpoint?: string;
  disabled: boolean;
  onEdit: (endpoint: string) => void;
  onChange: (policy: Policy) => void;
}

const ConnectionTools: React.FC<ConnectionToolsProps> = ({
  policy,
  endpoint,
  disabled,
  onEdit,
  onChange,
}) => {
  const connections = new Map<string, Policy["catalog"]>();
  for (const grant of policy.catalog) {
    const group = connections.get(grant.endpoint) ?? [];
    group.push(grant);
    connections.set(grant.endpoint, group);
  }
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
    return (
      <>
        <Text>
          Edit an MCP server to choose which tools are available to apps and service tokens.
        </Text>
        {!connections.size && <Text>No MCP servers configured.</Text>}
        {Array.from(connections, ([address, grants]) => (
          <Card key={address}>
            <Box alignItems="center" direction="row" gap={3}>
              <Box flex="grow" gap={1}>
                <Heading>{address}</Heading>
                <Text>
                  {grants.filter((grant) => enabled.has(grant.scope)).length} of {grants.length}{" "}
                  tools enabled
                </Text>
              </Box>
              <Button
                onClick={() => onEdit(address)}
                testID="gateway-connection-edit"
                text="Edit"
                variant="outline"
              />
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
        <Heading>{endpoint}</Heading>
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
                  {tool.label !== tool.tools[0] && tool.label !== `Write · ${tool.tools[0]}` && (
                    <Text>{tool.label}</Text>
                  )}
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
      title={endpoint ? "Edit connection" : titles[view]}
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
            ) : view === "connections" ? (
              <ConnectionTools
                disabled={isLoading}
                endpoint={endpoint}
                onChange={update}
                onEdit={edit}
                policy={policy}
              />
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
                                {grant.tools.length === 1 &&
                                (grant.label === grant.tools[0] ||
                                  grant.label === `Write · ${grant.tools[0]}`)
                                  ? ""
                                  : ` · ${grant.tools.join(", ")}`}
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
            {(view !== "connections" || endpoint) && (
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
