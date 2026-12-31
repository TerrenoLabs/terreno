import {describe, expect, it} from "bun:test";

import type {ArtifactsVersionsRes} from "@/store/apiSdk";

import {type ArtifactResponse, toResolvedArtifact} from "./artifacts";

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

const resolve = (
  overrides: Partial<Parameters<typeof toResolvedArtifact>[0]> = {}
): ReturnType<typeof toResolvedArtifact> =>
  toResolvedArtifact({artifact: buildArtifact(), versions: undefined, ...overrides});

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

describe("toResolvedArtifact role", () => {
  it("is viewer when there is no signed-in user", () => {
    expect(resolve().role).toBe("viewer");
  });

  it("is owner for the artifact's owner", () => {
    expect(resolve({userId: "user-owner"}).role).toBe("owner");
  });

  it("is editor for an editor on the access list", () => {
    expect(resolve({userId: "user-editor"}).role).toBe("editor");
  });

  it("is viewer for a viewer on the access list", () => {
    expect(resolve({userId: "user-viewer"}).role).toBe("viewer");
  });

  it("is viewer for a user missing from the access list, or when access is absent", () => {
    expect(resolve({userId: "user-other"}).role).toBe("viewer");
    expect(
      resolve({
        artifact: buildArtifact({access: undefined as unknown as ArtifactResponse["access"]}),
        userId: "user-editor",
      }).role
    ).toBe("viewer");
  });
});

describe("toResolvedArtifact artifact", () => {
  it("maps the artifact, its current version and workspace name", () => {
    expect(
      resolve({
        artifact: buildArtifact(),
        workspaceName: "Acme",
      }).artifact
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
      visibility: "workspace",
      workspaceName: "Acme",
    });
  });

  it("leaves out a missing current version and workspace name", () => {
    expect(
      resolve({
        artifact: buildArtifact({
          access: undefined as unknown as ArtifactResponse["access"],
          currentVersion: null,
          organizationId: null,
          visibility: "restricted",
        }),
      }).artifact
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
    const artifact = resolve({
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
    }).artifact;
    expect(artifact.currentVersion).toEqual({
      _id: "version-9",
      mimeType: "image/svg+xml",
      svg: "<svg>logo</svg>",
      version: 9,
    });
  });
});

describe("toResolvedArtifact versions", () => {
  it("sorts versions oldest first and keeps only the viewer's fields", () => {
    expect(resolve({versions: buildVersions()}).versions).toEqual([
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
    resolve({versions});
    expect(versions.map((version) => version.version)).toEqual([3, 1, 2]);
  });

  it("is empty when versions have not loaded", () => {
    expect(resolve().versions).toEqual([]);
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
