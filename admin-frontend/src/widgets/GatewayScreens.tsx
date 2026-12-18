import {Box, Button, Card, Heading, Spinner, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";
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
    targets: string[];
    description?: string;
  }[];
}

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
    <AdminScreenPage scroll testID={`gateway-${view}-screen`} title={titles[view]}>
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
              <>
                <Text>
                  Enable trusted upstream tools here, then grant access to individual OAuth apps or
                  service tokens. Disabling a connection pauses all of its grants.
                </Text>
                <Button
                  disabled={isLoading || enabled.length === policy.catalog.length}
                  onClick={() =>
                    update({...policy, enabledScopes: policy.catalog.map((grant) => grant.scope)})
                  }
                  testID="gateway-enable-all"
                  text="Enable all connections"
                  variant="outline"
                />
                {policy.catalog.map((grant) => {
                  const connected = policy.enabledScopes.includes(grant.scope);
                  return (
                    <Card key={grant.scope}>
                      <Box gap={2}>
                        <Heading>{grant.label}</Heading>
                        <Text>{[...new Set(grant.targets)].join(", ")}</Text>
                        <Text>{grant.tools.join(", ")}</Text>
                        <Text>
                          {grant.access === "write" ? "Can change upstream data" : "Read only"}
                        </Text>
                        <Button
                          disabled={isLoading}
                          onClick={() =>
                            update({
                              ...policy,
                              enabledScopes: connected
                                ? policy.enabledScopes.filter((item) => item !== grant.scope)
                                : [...policy.enabledScopes, grant.scope],
                            })
                          }
                          testID={`gateway-connection-toggle-${grant.label}`}
                          text={connected ? "Disable connection" : "Enable connection"}
                          variant={connected ? "outline" : "primary"}
                        />
                      </Box>
                    </Card>
                  );
                })}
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
            <Button
              disabled={!draft}
              loading={isLoading}
              onClick={submit}
              testID="gateway-save-button"
              text="Save changes"
            />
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
