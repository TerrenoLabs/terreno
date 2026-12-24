---
category: Added
---

**The MCP gateway prefixes a server's tools with its name when a tool name is already taken.** When an admin adds a server from **MCP Gateway → Connections** and leaves **Tool prefix** blank, the gateway compares the server's tools with every tool already served. If any name clashes, every tool on that server is served under a prefix made from the server name, such as `linear_search`, and the server's card names the clashing tools and servers. A typed prefix still wins. The gateway keeps the prefix it chose, and **Refresh tools** never renames a running server's tools: a refresh that finds a new clash is refused and names the tools. `GET /mcp-gateway/policy` adds `toolPrefix` and `prefixClashes` to each connection.
