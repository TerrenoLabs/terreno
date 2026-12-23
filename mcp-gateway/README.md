# @terreno/mcp-gateway

Expose curated read and write tools or discover an upstream catalog through Terreno MCP OAuth. Configure owners, connections, app grants and machine access in the admin console.

> **Warning:** by default any admin can add MCP servers from the console. On gateways that reach PHI or production systems, set `MCP_GATEWAY_CONNECTIONS=config` to lock servers to deployment code. See [Choose who manages connections](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/mcp-gateway.md#choose-who-manages-connections).

See the [gateway reference](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/mcp-gateway.md) for host registration, policy and deployment.
