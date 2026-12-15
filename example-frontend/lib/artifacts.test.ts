import {afterEach, describe, expect, it, mock, spyOn} from "bun:test";
import type {ArtifactViewerVersion} from "@terreno/ui";
import {Linking, Platform} from "react-native";

import type {ArtifactsVersionsRes} from "@/store/apiSdk";

import {
  type ArtifactResponse,
  artifactRoleFor,
  downloadArtifactVersion,
  toResolvedArtifact,
  toViewerArtifact,
  toViewerVersions,
} from "./artifacts";

const buildArtifact = (overrides: Partial<ArtifactResponse> = {}): ArtifactResponse => ({
  _id: "artifact-1",
  access: [
    {email: "editor@example.com", role: "editor", userId: "user-editor"},
    {email: "viewer@example.com", role: "viewer", userId: "user-viewer"},
  ],
  currentVersion: {
    _id: "version-2",
    displayUrl: "https://files.example.com/poster-v2.png",
    mimeType: "image/png",
    model: "image-model",
    prompt: "A bake sale poster",
    version: 2,
  },
  description: "Poster for the bake sale",
  kind: "design",
  name: "Bake sale poster",
  organizationId: "org-acme",
  ownerId: "user-owner",
  visibility: "workspace",
  ...overrides,
});

const buildVersions = (): ArtifactsVersionsRes => [
  {
    _id: "version-3",
    created: "2026-12-03T00:00:00.000Z",
    createdBy: "user-owner",
    mimeType: "image/svg+xml",
    model: "image-model",
    prompt: "Third",
    svg: "<svg>3</svg>",
    version: 3,
  },
  {
    _id: "version-1",
    created: "2026-12-01T00:00:00.000Z",
    createdBy: "user-owner",
    displayUrl: "https://files.example.com/v1.png",
    mimeType: "image/png",
    model: "image-model",
    prompt: "First",
    version: 1,
  },
  {
    _id: "version-2",
    created: "2026-12-02T00:00:00.000Z",
    createdBy: "user-owner",
    mimeType: "image/png",
    model: "image-model",
    prompt: "Second",
    version: 2,
  },
];

describe("artifactRoleFor", () => {
  it("is viewer when there is no signed-in user", () => {
    expect(artifactRoleFor({artifact: buildArtifact()})).toBe("viewer");
  });

  it("is owner for the artifact's owner", () => {
    expect(artifactRoleFor({artifact: buildArtifact(), userId: "user-owner"})).toBe("owner");
  });

  it("is editor for an editor on the access list", () => {
    expect(artifactRoleFor({artifact: buildArtifact(), userId: "user-editor"})).toBe("editor");
  });

  it("is viewer for a viewer on the access list", () => {
    expect(artifactRoleFor({artifact: buildArtifact(), userId: "user-viewer"})).toBe("viewer");
  });

  it("is viewer for a user missing from the access list, or when access is absent", () => {
    expect(artifactRoleFor({artifact: buildArtifact(), userId: "user-other"})).toBe("viewer");
    expect(
      artifactRoleFor({
        artifact: {access: undefined as unknown as ArtifactResponse["access"], ownerId: "x"},
        userId: "user-editor",
      })
    ).toBe("viewer");
  });
});

describe("toViewerArtifact", () => {
  it("maps the artifact, its current version, template and workspace names", () => {
    expect(
      toViewerArtifact({
        artifact: buildArtifact(),
        templateName: "Poster template",
        workspaceName: "Acme",
      })
    ).toEqual({
      _id: "artifact-1",
      access: [
        {email: "editor@example.com", role: "editor", userId: "user-editor"},
        {email: "viewer@example.com", role: "viewer", userId: "user-viewer"},
      ],
      currentVersion: {
        _id: "version-2",
        displayUrl: "https://files.example.com/poster-v2.png",
        mimeType: "image/png",
        version: 2,
      },
      kind: "design",
      name: "Bake sale poster",
      organizationId: "org-acme",
      templateName: "Poster template",
      visibility: "workspace",
      workspaceName: "Acme",
    });
  });

  it("leaves out a missing current version, template and workspace names", () => {
    expect(
      toViewerArtifact({
        artifact: buildArtifact({
          access: undefined as unknown as ArtifactResponse["access"],
          currentVersion: null,
          organizationId: null,
          visibility: "restricted",
        }),
      })
    ).toEqual({
      _id: "artifact-1",
      access: [],
      kind: "design",
      name: "Bake sale poster",
      organizationId: null,
      visibility: "restricted",
    });
  });

  it("keeps an SVG version's markup and drops the absent display URL", () => {
    const artifact = toViewerArtifact({
      artifact: buildArtifact({
        currentVersion: {
          _id: "version-9",
          mimeType: "image/svg+xml",
          model: "image-model",
          prompt: "Logo",
          svg: "<svg>logo</svg>",
          version: 9,
        },
      }),
    });
    expect(artifact.currentVersion).toEqual({
      _id: "version-9",
      mimeType: "image/svg+xml",
      svg: "<svg>logo</svg>",
      version: 9,
    });
  });
});

describe("toViewerVersions", () => {
  it("sorts versions oldest first and keeps only the viewer's fields", () => {
    expect(toViewerVersions(buildVersions())).toEqual([
      {
        _id: "version-1",
        displayUrl: "https://files.example.com/v1.png",
        mimeType: "image/png",
        version: 1,
      },
      {_id: "version-2", mimeType: "image/png", version: 2},
      {_id: "version-3", mimeType: "image/svg+xml", svg: "<svg>3</svg>", version: 3},
    ]);
  });

  it("does not reorder the array it was given", () => {
    const versions = buildVersions();
    toViewerVersions(versions);
    expect(versions.map((version) => version.version)).toEqual([3, 1, 2]);
  });

  it("is empty when versions have not loaded", () => {
    expect(toViewerVersions(undefined)).toEqual([]);
  });
});

describe("toResolvedArtifact", () => {
  it("bundles the viewer artifact, the caller's role and the sorted versions", () => {
    const resolved = toResolvedArtifact({
      artifact: buildArtifact({currentVersion: null}),
      userId: "user-editor",
      versions: buildVersions(),
      workspaceName: "Acme",
    });
    expect(resolved.role).toBe("editor");
    expect(resolved.artifact.workspaceName).toBe("Acme");
    expect(resolved.artifact.currentVersion).toBeUndefined();
    expect(resolved.versions.map((version) => version._id)).toEqual([
      "version-1",
      "version-2",
      "version-3",
    ]);
  });

  it("resolves a signed-out caller as viewer with no versions", () => {
    const resolved = toResolvedArtifact({artifact: buildArtifact(), versions: undefined});
    expect(resolved.role).toBe("viewer");
    expect(resolved.versions).toEqual([]);
    expect(resolved.artifact.workspaceName).toBeUndefined();
  });
});

describe("downloadArtifactVersion", () => {
  interface FakeLink {
    click: () => void;
    download: string;
    href: string;
  }

  const originalOS = Platform.OS;
  const globalWithDocument = globalThis as unknown as {document?: unknown};
  const originalDocument = globalWithDocument.document;
  const originalOpenURL = Linking.openURL;

  /** Swaps in a fresh `Linking.openURL` so its calls and results never reach other tests. */
  const stubOpenURL = (result: () => Promise<unknown>): ReturnType<typeof mock> => {
    const openURL = mock(result);
    (Linking as {openURL: unknown}).openURL = openURL;
    return openURL;
  };

  afterEach(() => {
    (Linking as {openURL: unknown}).openURL = originalOpenURL;
    (Platform as {OS: string}).OS = originalOS;
    globalWithDocument.document = originalDocument;
  });

  /** A stand-in `document` that records the download link web builds and clicks. */
  const installFakeDocument = (): {
    appended: FakeLink[];
    clicked: FakeLink[];
    removed: FakeLink[];
  } => {
    const appended: FakeLink[] = [];
    const clicked: FakeLink[] = [];
    const removed: FakeLink[] = [];
    globalWithDocument.document = {
      body: {
        appendChild: (link: FakeLink): void => {
          appended.push(link);
        },
        removeChild: (link: FakeLink): void => {
          removed.push(link);
        },
      },
      createElement: (tag: string): FakeLink => {
        expect(tag).toBe("a");
        const link: FakeLink = {
          click: (): void => {
            clicked.push(link);
          },
          download: "",
          href: "",
        };
        return link;
      },
    };
    (Platform as {OS: string}).OS = "web";
    return {appended, clicked, removed};
  };

  const pngVersion: ArtifactViewerVersion = {
    _id: "version-2",
    displayUrl: "https://files.example.com/poster-v2.png",
    mimeType: "image/png",
    version: 2,
  };

  it("saves a version through a download link named <name>-v<n>.<ext> on web", () => {
    const {appended, clicked, removed} = installFakeDocument();
    downloadArtifactVersion({name: "Bake sale / poster", version: pngVersion});
    expect(clicked).toHaveLength(1);
    expect(clicked[0].href).toBe("https://files.example.com/poster-v2.png");
    expect(clicked[0].download).toBe("Bake-sale-poster-v2.png");
    expect(appended).toEqual(clicked);
    expect(removed).toEqual(clicked);
  });

  it("saves an SVG-only version as a data URL with an .svg extension on web", () => {
    const {clicked} = installFakeDocument();
    downloadArtifactVersion({
      name: "logo",
      version: {_id: "version-1", mimeType: "image/svg+xml", svg: "<svg>a b</svg>", version: 1},
    });
    expect(clicked[0].href).toBe("data:image/svg+xml;charset=utf-8,%3Csvg%3Ea%20b%3C%2Fsvg%3E");
    expect(clicked[0].download).toBe("logo-v1.svg");
  });

  it("falls back to a .bin extension for an unknown mime type", () => {
    const {clicked} = installFakeDocument();
    downloadArtifactVersion({
      name: "clip",
      version: {
        _id: "version-4",
        displayUrl: "https://files.example.com/clip",
        mimeType: "video/mp4",
        version: 4,
      },
    });
    expect(clicked[0].download).toBe("clip-v4.bin");
  });

  it("opens the version's file on native", () => {
    const openURL = stubOpenURL(() => Promise.resolve(true));
    (Platform as {OS: string}).OS = "ios";
    downloadArtifactVersion({name: "poster", version: pngVersion});
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith("https://files.example.com/poster-v2.png");
  });

  it("warns when native cannot open the file", async () => {
    const failure = new Error("no handler");
    stubOpenURL(() => Promise.reject(failure));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    (Platform as {OS: string}).OS = "android";
    downloadArtifactVersion({name: "poster", version: pngVersion});
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith("Failed to open artifact", failure);
  });

  it("warns and does nothing when the version has no file", () => {
    const {clicked} = installFakeDocument();
    const openURL = stubOpenURL(() => Promise.resolve(true));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    downloadArtifactVersion({
      name: "poster",
      version: {_id: "version-5", mimeType: "image/png", version: 5},
    });
    expect(warn).toHaveBeenCalledWith("This artifact version has no file to download", "version-5");
    expect(clicked).toHaveLength(0);
    expect(openURL).not.toHaveBeenCalled();
  });

  it("does not use an SVG mime type without markup", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    downloadArtifactVersion({
      name: "poster",
      version: {_id: "version-6", mimeType: "image/svg+xml", version: 6},
    });
    expect(warn).toHaveBeenCalledWith("This artifact version has no file to download", "version-6");
  });
});
