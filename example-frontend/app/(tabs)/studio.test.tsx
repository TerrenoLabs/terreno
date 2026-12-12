import {afterEach, beforeEach, describe, it, type Mock, mock} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {act, fireEvent, type RenderResult, render, waitFor} from "@testing-library/react-native";
import {assert} from "chai";
import type React from "react";
import type {ReactNode} from "react";
import {Linking, useWindowDimensions} from "react-native";
import {SafeAreaProvider} from "react-native-safe-area-context";

import {setActiveWorkspaceId} from "@/store/workspace";

// Assumed: `app/(tabs)/studio.tsx` default-exports the Studio screen. It reads artifacts through
// the generated `useGetGptArtifactsQuery` (GET /gpt/artifacts) and orgs through the generated
// organizations hooks, shows "No artifacts yet" for an empty list, and on a failed list request
// shows error text plus a button labelled "Retry" that refetches.
import StudioScreen from "./studio";

const SAFE_AREA_METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

/** A width at the native desktop floor (`xl`), where the viewer opens as a side panel. */
const DESKTOP_WINDOW = {fontScale: 1, height: 1000, scale: 2, width: 1600};

const signedInSession = {
  getSession: async () => ({
    user: {email: "user-1@example.com", id: "user-1", name: "User One"},
    userId: "user-1",
  }),
  signOut: async (): Promise<void> => {},
};

type Artifact = Record<string, unknown> & {_id: string};

interface ServerState {
  artifacts: Artifact[];
  failDetail: boolean;
  failList: boolean;
  failRender: boolean;
  versions: Record<string, Record<string, unknown>[]>;
  workspaces: {_id: string; name: string}[];
}

interface LoggedRequest {
  body?: unknown;
  method: string;
  path: string;
}

const server: ServerState = {
  artifacts: [],
  failDetail: false,
  failList: false,
  failRender: false,
  versions: {},
  workspaces: [],
};
const artifactListCalls: string[] = [];
const requests: LoggedRequest[] = [];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {headers: {"Content-Type": "application/json"}, status});

const version = (n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  _id: `version-${n}`,
  displayUrl: `https://files.example.com/poster-v${n}.png`,
  mimeType: "image/png",
  model: "image-model",
  prompt: `Poster ${n}`,
  version: n,
  ...overrides,
});

const posterArtifact = (overrides: Partial<Artifact> = {}): Artifact => ({
  _id: "a1",
  access: [],
  currentVersion: version(2),
  description: "",
  kind: "design",
  name: "Bake sale poster",
  organizationId: null,
  ownerId: "user-1",
  visibility: "restricted",
  ...overrides,
});

const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  requests.push({body, method, path: url.pathname});

  if (url.pathname === "/users/workspaces") {
    return json(server.workspaces);
  }
  if (url.pathname === "/auth/me") {
    return json({_id: "user-1", email: "user-1@example.com", name: "User One"});
  }
  const match = /^\/gpt\/artifacts\/([^/]+)(?:\/(versions|render|share))?$/.exec(url.pathname);
  if (match) {
    const [, id, action] = match;
    const artifact = server.artifacts.find((candidate) => candidate._id === id);
    if (action === "versions") {
      return json(server.versions[id] ?? []);
    }
    if (action === "render") {
      if (server.failRender) {
        return json({status: 500, title: "Template render failed"}, 500);
      }
      const rendered = posterArtifact({_id: "d9", name: String(body?.name ?? "")});
      server.artifacts.push(rendered);
      return json(rendered);
    }
    if (action === "share") {
      return json(artifact);
    }
    if (server.failDetail || !artifact) {
      return json({status: 500, title: "Could not load artifact"}, 500);
    }
    return json(artifact);
  }
  if (url.pathname.startsWith("/gpt/artifacts")) {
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

/** Unmount callbacks for every screen a test rendered. */
const mounted: (() => void)[] = [];

const renderStudio = (): RenderResult => {
  const view = render(<StudioScreen />, {wrapper: Wrapper});
  mounted.push(view.unmount);
  return view;
};

/** Presses an artifact row, which is a clickable Box labelled "<name>, <kind>". */
const openRow = async (view: RenderResult, label: string): Promise<void> => {
  await act(async () => {
    fireEvent(view.getByLabelText(label), "click");
  });
};

/** Presses a filter segment by its label. */
const pressSegment = async (view: RenderResult, label: string): Promise<void> => {
  const segment = view.UNSAFE_root.find(
    // The test preload's Heading host element passes its label as the last child.
    (node) => (node.type as unknown) === "Heading" && [node.props.children].flat().includes(label)
  );
  await act(async () => {
    fireEvent.press(segment);
  });
};

const press = async (view: RenderResult, testID: string): Promise<void> => {
  await act(async () => {
    fireEvent.press(view.getByTestId(testID));
  });
};

const windowDimensions = useWindowDimensions as unknown as Mock<() => typeof DESKTOP_WINDOW>;
const narrowWindow = windowDimensions.getMockImplementation();
const originalOpenURL = Linking.openURL;

describe("StudioScreen", () => {
  beforeEach(() => {
    server.artifacts = [];
    server.failDetail = false;
    server.failList = false;
    server.failRender = false;
    server.versions = {};
    server.workspaces = [];
    artifactListCalls.length = 0;
    requests.length = 0;
    apiClient.reset();
  });

  afterEach(() => {
    // Unmount first: a mounted screen refetches on reset, and that late request would land in
    // the next test's request log.
    for (const unmount of mounted.splice(0)) {
      unmount();
    }
    if (narrowWindow) {
      windowDimensions.mockImplementation(narrowWindow);
    }
    (Linking as {openURL: unknown}).openURL = originalOpenURL;
    setActiveWorkspaceId(null);
    apiClient.reset();
  });

  it("shows 'No artifacts yet' when the library is empty", async () => {
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("No artifacts yet")));
  });

  it("lists an artifact by name when the request succeeds", async () => {
    server.artifacts = [posterArtifact({currentVersion: null, visibility: "workspace"})];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    assert.isNull(view.queryByText("No artifacts yet"));
    assert.exists(view.getByText("Design"));
  });

  it("shows error text and a Retry button that refetches when the list request fails", async () => {
    server.failList = true;
    server.artifacts = [posterArtifact({_id: "a2", name: "Recovered poster"})];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Retry")));
    assert.exists(view.getByText("Could not load artifacts"));
    assert.isNull(view.queryByText("No artifacts yet"));
    const callsBefore = artifactListCalls.length;

    server.failList = false;
    await act(async () => {
      fireEvent.press(view.getByText("Retry"));
    });

    await waitFor(() => assert.exists(view.getByText("Recovered poster")));
    assert.isAbove(artifactListCalls.length, callsBefore);
  });

  it("narrows the list with the filter segments", async () => {
    server.artifacts = [
      posterArtifact(),
      posterArtifact({_id: "c1", currentVersion: null, kind: "character", name: "Captain Crumb"}),
    ];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Captain Crumb")));
    assert.exists(view.getByText("Design · v2"));

    await pressSegment(view, "Characters");
    assert.exists(view.getByText("Captain Crumb"));
    assert.isNull(view.queryByText("Bake sale poster"));

    await pressSegment(view, "Images");
    assert.exists(view.getByText("Nothing under Images yet."));
    assert.isNull(view.queryByText("Captain Crumb"));

    await pressSegment(view, "All");
    assert.exists(view.getByText("Bake sale poster"));
    assert.exists(view.getByText("Captain Crumb"));
  });

  it("opens an artifact in a full-screen sheet below the desktop floor and Back closes it", async () => {
    server.artifacts = [
      posterArtifact({appearance: "Round glasses", description: "For the school fair"}),
    ];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));

    await openRow(view, "Bake sale poster, Design");

    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer")));
    assert.exists(view.getByTestId("studio-viewer-sheet"));
    assert.isNull(view.queryByTestId("studio-viewer-panel"));
    assert.exists(view.getByText("Appearance"));
    assert.exists(view.getByText("Round glasses"));
    assert.exists(view.getByText("For the school fair"));

    await press(view, "studio-viewer-sheet-back");
    assert.isNull(view.queryByTestId("studio-viewer-sheet"));
    assert.isNull(view.queryByTestId("artifact-viewer"));
  });

  it("opens an artifact in a side panel at the desktop floor", async () => {
    windowDimensions.mockImplementation(() => DESKTOP_WINDOW);
    server.artifacts = [posterArtifact()];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));

    await openRow(view, "Bake sale poster, Design");

    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer")));
    assert.exists(view.getByTestId("studio-viewer-panel"));
    assert.isNull(view.queryByTestId("studio-viewer-sheet"));
  });

  it("downloads the current version, then the version picked in the strip", async () => {
    const openURL = mock(() => Promise.resolve(true));
    (Linking as {openURL: unknown}).openURL = openURL;
    server.artifacts = [posterArtifact()];
    server.versions = {a1: [version(2), version(1)]};
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");
    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer-version-1")));

    await press(view, "artifact-viewer-download");
    assert.deepEqual(openURL.mock.calls, [["https://files.example.com/poster-v2.png"]]);

    await press(view, "artifact-viewer-version-1");
    await press(view, "artifact-viewer-download");
    assert.deepEqual(openURL.mock.calls, [
      ["https://files.example.com/poster-v2.png"],
      ["https://files.example.com/poster-v1.png"],
    ]);
  });

  it("shares a personal artifact without a visibility", async () => {
    server.artifacts = [posterArtifact()];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");
    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer-share")));

    await press(view, "artifact-viewer-share");
    await press(view, "share-save");

    await waitFor(() =>
      assert.deepEqual(
        requests.filter((request) => request.method === "POST"),
        [{body: {access: []}, method: "POST", path: "/gpt/artifacts/a1/share"}]
      )
    );
  });

  it("shares a workspace artifact with its visibility", async () => {
    server.workspaces = [{_id: "org-acme", name: "Acme"}];
    server.artifacts = [posterArtifact({organizationId: "org-acme", visibility: "workspace"})];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");
    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer-share")));

    await press(view, "artifact-viewer-share");
    await press(view, "share-save");

    await waitFor(() =>
      assert.deepEqual(
        requests.filter((request) => request.method === "POST"),
        [
          {
            body: {access: [], visibility: "workspace"},
            method: "POST",
            path: "/gpt/artifacts/a1/share",
          },
        ]
      )
    );
  });

  it("shows the detail error with Retry and Close when the artifact cannot load", async () => {
    server.artifacts = [posterArtifact()];
    server.failDetail = true;
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");

    await waitFor(() => assert.exists(view.getByText("Could not load artifact")));
    assert.exists(view.getByText("Close"));

    server.failDetail = false;
    await act(async () => {
      fireEvent.press(view.getByText("Retry"));
    });
    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer")));
  });

  it("closes the detail error with Close", async () => {
    server.artifacts = [posterArtifact()];
    server.failDetail = true;
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");
    await waitFor(() => assert.exists(view.getByText("Close")));

    await act(async () => {
      fireEvent.press(view.getByText("Close"));
    });

    assert.isNull(view.queryByText("Could not load artifact"));
    assert.isNull(view.queryByTestId("studio-viewer-sheet"));
  });

  it("renders a template into a new design and opens it", async () => {
    server.artifacts = [
      posterArtifact({
        _id: "t1",
        currentVersion: null,
        kind: "template",
        name: "Event poster",
        variables: [
          {default: "Bake sale", kind: "text", label: "Headline", name: "headline"},
          {kind: "character", label: "Hero", name: "hero"},
          {kind: "color", label: "Accent", name: "accent"},
        ],
      }),
    ];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Event poster")));
    await openRow(view, "Event poster, Template");
    await waitFor(() => assert.exists(view.getByTestId("studio-render-form")));
    assert.exists(view.getByText("A character's name"));
    assert.exists(view.getByText("A color such as #336699"));
    assert.isTrue(view.getByTestId("studio-render-submit").props.disabled);

    await act(async () => {
      fireEvent.changeText(view.getByTestId("studio-render-var-hero"), "Captain Crumb");
      fireEvent.changeText(view.getByTestId("studio-render-name"), "  Fair poster  ");
    });
    await press(view, "studio-render-submit");

    await waitFor(() => assert.exists(view.getByText("Fair poster")));
    assert.deepEqual(
      requests.filter((request) => request.method === "POST"),
      [
        {
          body: {
            name: "Fair poster",
            values: {accent: "", headline: "Bake sale", hero: "Captain Crumb"},
          },
          method: "POST",
          path: "/gpt/artifacts/t1/render",
        },
      ]
    );
    assert.isNull(view.queryByTestId("studio-render-form"));
  });

  it("shows the server's error when a template fails to render", async () => {
    const warn = mock((..._args: unknown[]): void => {});
    const originalWarn = console.warn;
    console.warn = warn;
    try {
      server.failRender = true;
      server.artifacts = [
        posterArtifact({_id: "t1", currentVersion: null, kind: "template", name: "Event poster"}),
      ];
      const view = renderStudio();
      await waitFor(() => assert.exists(view.getByText("Event poster")));
      await openRow(view, "Event poster, Template");
      await waitFor(() => assert.exists(view.getByTestId("studio-render-name")));

      await act(async () => {
        fireEvent.changeText(view.getByTestId("studio-render-name"), "Fair poster");
      });
      await press(view, "studio-render-submit");

      await waitFor(() => assert.exists(view.getByText("Template render failed")));
      assert.exists(view.getByTestId("studio-render-form"));
      assert.equal(warn.mock.calls[0]?.[0], "Failed to render template");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("closes the open artifact and switches workspace when another one is picked", async () => {
    server.workspaces = [{_id: "org-acme", name: "Acme"}];
    server.artifacts = [posterArtifact()];
    const view = renderStudio();
    await waitFor(() => assert.exists(view.getByText("Bake sale poster")));
    await openRow(view, "Bake sale poster, Design");
    await waitFor(() => assert.exists(view.getByTestId("artifact-viewer")));
    await waitFor(() => assert.exists(view.getByTestId("web_dropdown_option_org-acme")));

    await press(view, "web_picker");
    await press(view, "web_dropdown_option_org-acme");

    assert.isNull(view.queryByTestId("artifact-viewer"));
    await waitFor(() => assert.equal(view.getByTestId("text_input").props.children, "Acme"));
  });
});
