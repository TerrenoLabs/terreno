import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {act, renderHook, waitFor} from "@testing-library/react-native";
import type React from "react";
import type {ReactNode} from "react";

import {
  getActiveWorkspaceId,
  getIsWorkspaceHydrated,
  setActiveWorkspaceId,
} from "@/store/workspace";

import {type UseWorkspaceResult, useWorkspace} from "./useWorkspace";

const signedInSession = {
  getSession: async () => ({
    user: {email: "user-1@example.com", id: "user-1", name: "User One"},
    userId: "user-1",
  }),
  signOut: async (): Promise<void> => {},
};

const signedOutSession = {
  getSession: async () => null,
  signOut: async (): Promise<void> => {},
};

const WORKSPACES = [
  {_id: "org-acme", name: "Acme"},
  {_id: "org-globex", name: "Globex"},
];

/** What GET /users/workspaces answers in the current test. */
const server: {workspacesBody: unknown} = {workspacesBody: WORKSPACES};
const workspaceRequests: string[] = [];
const invalidatedTags: string[][] = [];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {headers: {"Content-Type": "application/json"}, status});

const fakeFetch = async (input: string): Promise<Response> => {
  if (input.includes("/users/workspaces")) {
    workspaceRequests.push(input);
    return json(server.workspacesBody);
  }
  return json({data: [], limit: 50, more: false, page: 1, total: 0});
};

const apiClient = createApiClient({baseUrl: "http://localhost:4000", fetchImpl: fakeFetch});
const realInvalidateTags = apiClient.invalidateTags;
apiClient.invalidateTags = (tags: readonly string[]): void => {
  invalidatedTags.push([...tags]);
  realInvalidateTags(tags);
};

const wrapperFor =
  (source: typeof signedInSession | typeof signedOutSession): React.FC<{children: ReactNode}> =>
  ({children}) => (
    <SessionProvider source={source}>
      <ApiClientProvider client={apiClient}>{children}</ApiClientProvider>
    </SessionProvider>
  );

/** Unmount callbacks for every hook a test rendered. */
const mounted: (() => void)[] = [];

/** Renders a hook in the session and API client providers, tracked for unmounting. */
const renderTracked = <T,>(
  hook: () => T,
  source: typeof signedInSession | typeof signedOutSession = signedInSession
): {result: {current: T}} => {
  const rendered = renderHook(hook, {wrapper: wrapperFor(source)});
  mounted.push(rendered.unmount);
  return rendered;
};

const renderWorkspace = (
  source: typeof signedInSession | typeof signedOutSession = signedInSession
): {result: {current: UseWorkspaceResult}} => renderTracked(() => useWorkspace(), source);

/** Waits until the org list has loaded into the picker options. */
const waitForOrgs = async (result: {current: UseWorkspaceResult}): Promise<void> => {
  await waitFor(() => expect(result.current.options).toHaveLength(3));
};

describe("useWorkspace", () => {
  beforeEach(() => {
    server.workspacesBody = WORKSPACES;
    workspaceRequests.length = 0;
    invalidatedTags.length = 0;
    apiClient.reset();
  });

  afterEach(() => {
    // Unmount first: a mounted hook refetches on reset, and that late request would land in the
    // next test's request log.
    for (const unmount of mounted.splice(0)) {
      unmount();
    }
    // The live workspace is module state; leave Personal for the next test or file.
    setActiveWorkspaceId(null);
    apiClient.reset();
  });

  it("hydrates from the stored choice, an empty value meaning Personal, and stops loading", async () => {
    const {result} = renderWorkspace();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(getIsWorkspaceHydrated()).toBe(true);
    expect(result.current.workspaceId).toBeNull();
    expect(result.current.workspaceName).toBeUndefined();
  });

  it("lists Personal first, then each organization the user belongs to", async () => {
    const {result} = renderWorkspace();
    await waitForOrgs(result);
    expect(result.current.options).toEqual([
      {id: null, name: "Personal"},
      {id: "org-acme", name: "Acme"},
      {id: "org-globex", name: "Globex"},
    ]);
    expect(workspaceRequests).toEqual(["http://localhost:4000/users/workspaces"]);
  });

  it("reads organizations from a list envelope too", async () => {
    server.workspacesBody = {data: [{_id: "org-initech", name: "Initech"}]};
    const {result} = renderWorkspace();
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    expect(result.current.options).toEqual([
      {id: null, name: "Personal"},
      {id: "org-initech", name: "Initech"},
    ]);
  });

  it("offers only Personal when the response holds no list", async () => {
    server.workspacesBody = {data: "unexpected"};
    const {result} = renderWorkspace();
    await waitFor(() => expect(workspaceRequests).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.options).toEqual([{id: null, name: "Personal"}]);
  });

  it("does not request organizations while signed out", async () => {
    const {result} = renderWorkspace(signedOutSession);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceRequests).toEqual([]);
    expect(result.current.options).toEqual([{id: null, name: "Personal"}]);
  });

  it("switches to an organization, names it, and drops cached artifact reads", async () => {
    const {result} = renderWorkspace();
    await waitForOrgs(result);

    act(() => {
      result.current.setWorkspaceId("org-globex");
    });

    expect(result.current.workspaceId).toBe("org-globex");
    expect(result.current.workspaceName).toBe("Globex");
    expect(getActiveWorkspaceId()).toBe("org-globex");
    expect(invalidatedTags).toEqual([["artifacts"]]);

    act(() => {
      result.current.setWorkspaceId(null);
    });

    expect(result.current.workspaceId).toBeNull();
    expect(result.current.workspaceName).toBeUndefined();
    expect(invalidatedTags).toEqual([["artifacts"], ["artifacts"]]);
  });

  it("does nothing when the picked workspace is already active", async () => {
    const {result} = renderWorkspace();
    await waitForOrgs(result);
    act(() => {
      result.current.setWorkspaceId("org-acme");
    });
    invalidatedTags.length = 0;

    act(() => {
      result.current.setWorkspaceId("org-acme");
    });
    expect(result.current.workspaceId).toBe("org-acme");
    expect(invalidatedTags).toEqual([]);

    act(() => {
      result.current.setWorkspaceId(null);
    });
    invalidatedTags.length = 0;
    act(() => {
      // An empty id is Personal, which is already active.
      result.current.setWorkspaceId("");
    });
    expect(result.current.workspaceId).toBeNull();
    expect(invalidatedTags).toEqual([]);
  });

  it("shares the live workspace between every screen using the hook", async () => {
    const {result} = renderTracked(() => ({first: useWorkspace(), second: useWorkspace()}));
    await waitFor(() => expect(result.current.first.options).toHaveLength(3));

    act(() => {
      result.current.first.setWorkspaceId("org-acme");
    });

    expect(result.current.second.workspaceId).toBe("org-acme");
    expect(result.current.second.workspaceName).toBe("Acme");
  });

  it("falls back to Personal when the active organization is not one of the user's", async () => {
    setActiveWorkspaceId("org-gone");
    const {result} = renderWorkspace();
    expect(result.current.workspaceId).toBe("org-gone");
    expect(result.current.workspaceName).toBeUndefined();

    await waitFor(() => expect(result.current.workspaceId).toBeNull());
    expect(getActiveWorkspaceId()).toBeNull();
    expect(invalidatedTags).toEqual([["artifacts"]]);
  });
});
