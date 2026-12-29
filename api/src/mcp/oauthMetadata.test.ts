import {describe, expect, it} from "bun:test";
import express from "express";
import supertest from "supertest";
import {z} from "zod";

import type {McpOAuthGrant} from "../index";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  type McpOAuthOptions,
  redirectDestination,
  resolveMcpOAuthOption,
  sendProtocolJson,
} from "./oauthMetadata";
import {clearMCPRegistry, registerMCPTool} from "./registry";

const baseOptions: McpOAuthOptions = {
  consentUrl: "https://app.example.com/oauth/consent",
  enabled: true,
  issuer: "https://api.example.com",
};

// Takes `unknown` so the validation cases can pass invalid grants past the type checker.
const withGrants = (grants: unknown, extra: Record<string, unknown> = {}): McpOAuthOptions =>
  ({...baseOptions, ...extra, grants}) as McpOAuthOptions;

const READ_GRANT: McpOAuthGrant = {
  access: "read",
  description: "See your records. It cannot change anything.",
  label: "Read your data",
  scope: "mcp:read",
};
const WRITE_GRANT: McpOAuthGrant = {
  access: "write",
  description: "Create, update, and delete records for you.",
  label: "Change your data",
  scope: "mcp:write",
};

describe("sendProtocolJson", () => {
  it("serializes reflected input as JSON with a JSON content type", async () => {
    const app = express();
    app.get("/echo", (req, res) => {
      sendProtocolJson(res, 400, {error: "invalid_request", error_description: req.query.value});
    });

    const payload = "<script>alert(1)</script>";
    const res = await supertest(app).get("/echo").query({value: payload}).expect(400);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.text).toBe(JSON.stringify({error: "invalid_request", error_description: payload}));
  });
});

describe("resolveMcpOAuthOption grants", () => {
  it('resolves "readOnly" to the read preset', () => {
    const resolved = resolveMcpOAuthOption(withGrants("readOnly"));

    expect(resolved?.scopesSupported).toEqual(["mcp:read"]);
    expect(resolved?.grants).toEqual([READ_GRANT]);
  });

  it('resolves "readWrite" to read then write, in that order', () => {
    const resolved = resolveMcpOAuthOption(withGrants("readWrite"));

    expect(resolved?.scopesSupported).toEqual(["mcp:read", "mcp:write"]);
    expect(resolved?.grants).toEqual([READ_GRANT, WRITE_GRANT]);
  });

  it("keeps a custom grant as given and derives scopesSupported from it", () => {
    const custom: McpOAuthGrant[] = [{access: "write", label: "Todos", scope: "todos"}];
    const resolved = resolveMcpOAuthOption(withGrants(custom));

    expect(resolved?.scopesSupported).toEqual(["todos"]);
    expect(resolved?.grants).toEqual(custom);
  });

  it("advertises preset scopes in the authorization-server metadata", () => {
    const readOnly = resolveMcpOAuthOption(withGrants("readOnly"));
    const readWrite = resolveMcpOAuthOption(withGrants("readWrite"));
    if (!(readOnly && readWrite)) {
      throw new Error("expected resolved options");
    }

    expect(buildAuthorizationServerMetadata(readOnly).scopes_supported).toEqual(["mcp:read"]);
    expect(buildAuthorizationServerMetadata(readWrite).scopes_supported).toEqual([
      "mcp:read",
      "mcp:write",
    ]);
  });

  it("leaves grants undefined and scopesSupported as [mcp] when neither is set", () => {
    const resolved = resolveMcpOAuthOption(baseOptions);

    expect(resolved?.scopesSupported).toEqual(["mcp"]);
    expect(resolved).toHaveProperty("grants", undefined);
  });

  it("keeps an explicit scopesSupported when grants is unset", () => {
    const resolved = resolveMcpOAuthOption({...baseOptions, scopesSupported: ["a", "b"]});

    expect(resolved?.scopesSupported).toEqual(["a", "b"]);
    expect(resolved).toHaveProperty("grants", undefined);
  });

  it("throws when both grants and scopesSupported are set", () => {
    // The per-occurrence text lives in `detail`; `title` (and so `message`) stays a stable summary.
    let caught: unknown;
    try {
      resolveMcpOAuthOption(withGrants("readOnly", {scopesSupported: ["mcp"]}));
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      detail: "mcpOAuth: set grants or scopesSupported, not both",
      title: "MCP OAuth is misconfigured",
    });
  });

  it("reads a live grant source on every access", () => {
    let current: McpOAuthGrant[] = [];
    const resolved = resolveMcpOAuthOption(withGrants(() => current));
    if (!resolved) {
      throw new Error("expected resolved options");
    }

    expect(resolved.scopesSupported).toEqual([]);
    current = [READ_GRANT];
    expect(resolved.scopesSupported).toEqual(["mcp:read"]);
    expect(resolved.grants).toEqual([READ_GRANT]);
    expect(buildAuthorizationServerMetadata(resolved).scopes_supported).toEqual(["mcp:read"]);
  });

  it("offers one grant per tool registered after it resolves with perTool", () => {
    clearMCPRegistry();
    try {
      const resolved = resolveMcpOAuthOption(withGrants("perTool"));
      if (!resolved) {
        throw new Error("expected resolved options");
      }
      expect(resolved.perToolGrants).toBe(true);
      const before = resolved.scopesSupported.length;
      registerMCPTool({
        access: "read",
        description: "Weather for a city",
        handler: async () => ({content: []}),
        name: "weather",
        zodSchema: z.object({city: z.string()}),
      });
      expect(resolved.scopesSupported).toContain("mcp:tool:weather");
      expect(resolved.scopesSupported.length).toBe(before + 1);
      expect(resolved.grants?.find((grant) => grant.scope === "mcp:tool:weather")).toEqual({
        access: "read",
        description: "Weather for a city",
        label: "weather",
        scope: "mcp:tool:weather",
      });
      expect(buildAuthorizationServerMetadata(resolved).scopes_supported).toContain(
        "mcp:tool:weather"
      );
    } finally {
      clearMCPRegistry();
    }
  });

  it("keeps the last valid list when a live grant source breaks", () => {
    let current: unknown = [READ_GRANT];
    const resolved = resolveMcpOAuthOption(withGrants(() => current));

    current = [READ_GRANT, READ_GRANT];
    expect(resolved?.scopesSupported).toEqual(["mcp:read"]);
    current = () => {
      throw new Error("boom");
    };
    expect(resolved?.grants).toEqual([READ_GRANT]);
  });

  it("throws at boot when a live grant source starts invalid", () => {
    expect(() =>
      resolveMcpOAuthOption(withGrants(() => [{access: "admin", scope: "x"}]))
    ).toThrow();
  });

  it("throws for an empty grants list", () => {
    expect(() => resolveMcpOAuthOption(withGrants([]))).toThrow();
  });

  it("throws for a duplicate scope", () => {
    const dup = [
      {access: "read", label: "A", scope: "todos"},
      {access: "write", label: "B", scope: "todos"},
    ];

    expect(() => resolveMcpOAuthOption(withGrants(dup))).toThrow();
  });

  it("throws for a scope containing a space", () => {
    expect(() =>
      resolveMcpOAuthOption(withGrants([{access: "read", label: "A", scope: "to dos"}]))
    ).toThrow();
  });

  it("throws for an unknown preset string", () => {
    expect(() => resolveMcpOAuthOption(withGrants("admin"))).toThrow();
  });

  it("throws for an invalid access level", () => {
    expect(() =>
      resolveMcpOAuthOption(withGrants([{access: "admin", label: "A", scope: "todos"}]))
    ).toThrow();
  });
});

describe("redirectDestination", () => {
  it("shows an https host alone and keeps the scheme on an app redirect", () => {
    expect(redirectDestination("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
    expect(redirectDestination("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(
      "cursor://anysphere.cursor-mcp"
    );
    expect(redirectDestination("evil://claude.ai/cb")).toBe("evil://claude.ai");
    expect(redirectDestination("myapp:/callback")).toBe("myapp:");
  });
});

const resolveOrThrow = (
  ...args: Parameters<typeof resolveMcpOAuthOption>
): NonNullable<ReturnType<typeof resolveMcpOAuthOption>> => {
  const resolved = resolveMcpOAuthOption(...args);
  if (!resolved) {
    throw new Error("expected mcpOAuth to resolve");
  }
  return resolved;
};

describe("buildProtectedResourceMetadata resource_name", () => {
  it("omits resource_name when no name is configured", () => {
    const resolved = resolveOrThrow(baseOptions);

    expect(resolved.resourceName).toBeUndefined();
    expect(buildProtectedResourceMetadata(resolved)).not.toHaveProperty("resource_name");
  });

  it("serves the configured name as resource_name", () => {
    const resolved = resolveOrThrow(baseOptions, {resourceName: "WristWorkout"});

    expect(buildProtectedResourceMetadata(resolved)).toMatchObject({
      resource: "https://api.example.com/mcp",
      resource_name: "WristWorkout",
    });
  });
});

describe("resolveMcpOAuthOption per-client scope selection", () => {
  const scopesFor = async (): Promise<string[]> => [];
  const detailOf = (run: () => unknown): string | undefined => {
    try {
      run();
    } catch (error) {
      return (error as {detail?: string}).detail;
    }
    return undefined;
  };

  it("accepts scopesFor with app-hosted consent", () => {
    expect(() =>
      resolveMcpOAuthOption({...baseOptions, consent: {mode: "url", scopesFor}})
    ).not.toThrow();
  });

  it("rejects scopesFor with built-in consent", () => {
    expect(
      detailOf(() => resolveMcpOAuthOption({...baseOptions, consent: {mode: "builtin", scopesFor}}))
    ).toBe("Per-client scope selection requires app-hosted consent");
  });

  it("rejects scopesFor when client metadata documents are enabled", () => {
    expect(
      detailOf(() =>
        resolveMcpOAuthOption({
          ...baseOptions,
          clientIdMetadataDocuments: {
            allowedClientIds: ["https://client.example/meta.json"],
            isEnabled: () => true,
          },
          consent: {mode: "url", scopesFor},
        } as McpOAuthOptions)
      )
    ).toBe("Per-client scope selection requires app-hosted consent");
  });
});
