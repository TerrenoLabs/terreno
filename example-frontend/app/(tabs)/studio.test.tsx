import {afterEach, beforeEach, describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {act, fireEvent, type RenderResult, render, waitFor} from "@testing-library/react-native";
import {assert} from "chai";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";

// Assumed: `app/(tabs)/studio.tsx` default-exports the Studio screen. It reads artifacts through
// the generated `useGetGptArtifactsQuery` (GET /gpt/artifacts) and orgs through the generated
// organizations hooks, shows "No artifacts yet" for an empty list, and on a failed list request
// shows error text plus a button labelled "Retry" that refetches.
import StudioScreen from "./studio";

const SAFE_AREA_METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

const signedInSession = {
  getSession: async () => ({
    user: {email: "user-1@example.com", id: "user-1", name: "User One"},
    userId: "user-1",
  }),
  signOut: async (): Promise<void> => {},
};

interface ServerState {
  artifacts: Record<string, unknown>[];
  failList: boolean;
}

const server: ServerState = {artifacts: [], failList: false};
const artifactListCalls: string[] = [];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {headers: {"Content-Type": "application/json"}, status});

const fakeFetch = async (input: string): Promise<Response> => {
  if (input.includes("/gpt/artifacts")) {
    artifactListCalls.push(input);
    if (server.failList) {
      return json({status: 500, title: "Could not load artifacts"}, 500);
    }
    return json({
      data: server.artifacts,
      limit: 50,
      more: false,
      page: 1,
      total: server.artifacts.length,
    });
  }
  return json({data: [], limit: 50, more: false, page: 1, total: 0});
};

const apiClient = createApiClient({baseUrl: "http://localhost:4000", fetchImpl: fakeFetch});

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <SessionProvider source={signedInSession}>
    <ApiClientProvider client={apiClient}>
      <TerrenoProvider>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
      </TerrenoProvider>
    </ApiClientProvider>
  </SessionProvider>
);

const renderStudio = (): RenderResult => render(<StudioScreen />, {wrapper: Wrapper});

describe("StudioScreen", () => {
  beforeEach(() => {
    server.artifacts = [];
    server.failList = false;
    artifactListCalls.length = 0;
    apiClient.reset();
  });

  afterEach(() => {
    apiClient.reset();
  });

  it("shows 'No artifacts yet' when the library is empty", async () => {
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("No artifacts yet")));
  });

  it("lists an artifact by name when the request succeeds", async () => {
    server.artifacts = [
      {
        _id: "a1",
        access: [],
        currentVersion: null,
        kind: "design",
        name: "Bake sale poster",
        organizationId: null,
        ownerId: "user-1",
        visibility: "workspace",
      },
    ];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    assert.isNull(view.queryByText("No artifacts yet"));
  });

  it("shows error text and a Retry button that refetches when the list request fails", async () => {
    server.failList = true;
    server.artifacts = [
      {
        _id: "a2",
        access: [],
        currentVersion: null,
        kind: "design",
        name: "Recovered poster",
        organizationId: null,
        ownerId: "user-1",
        visibility: "workspace",
      },
    ];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Retry")));
    assert.isNull(view.queryByText("No artifacts yet"));
    const callsBefore = artifactListCalls.length;

    server.failList = false;
    await act(async () => {
      fireEvent.press(view.getByText("Retry"));
    });

    await waitFor(() => assert.exists(view.getByText("Recovered poster")));
    assert.isAbove(artifactListCalls.length, callsBefore);
  });
});
