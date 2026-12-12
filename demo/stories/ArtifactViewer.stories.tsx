import type {
  ArtifactViewerArtifact,
  ArtifactViewerRole,
  ArtifactViewerVersion,
  ShareArtifactModalArtifact,
  ShareArtifactPayload,
} from "@terreno/ui";
import {ArtifactViewer, Box, Button, ShareArtifactModal, Text} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";

// A 64x64 PNG so the demo draws a real image without a network request.
const DEMO_IMAGE_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR42u3PQQkAAAgEsOtjKTPY/2EE38JgBZbqeS0CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICApcFG3TQ4h4AqHMAAAAASUVORK5CYII=";

const VERSIONS: ArtifactViewerVersion[] = [1, 2, 3].map((version) => ({
  _id: `v${version}`,
  displayUrl: DEMO_IMAGE_URL,
  mimeType: "image/png",
  version,
}));

const POSTER: ArtifactViewerArtifact = {
  _id: "poster",
  access: [
    {email: "alex@example.com", role: "editor", userId: "u1"},
    {email: "sam@example.com", role: "viewer", userId: "u2"},
  ],
  characters: ["Maya"],
  currentVersion: VERSIONS[2],
  kind: "image",
  name: "Bake sale poster",
  organizationId: "org1",
  templateName: "Event poster",
  visibility: "workspace",
  workspaceName: "Acme Studio",
};

const PERSONAL_POSTER: ShareArtifactModalArtifact = {
  _id: "personal-poster",
  access: [],
  name: "Bake sale poster",
  visibility: "restricted",
};

const describeShare = (payload: ShareArtifactPayload): string => {
  const people = payload.access.map((entry) => `${entry.email} (${entry.role})`).join(", ");
  return `Shared (${payload.visibility}) with ${people || "no one"}.`;
};

const LOGO_VERSION: ArtifactViewerVersion = {
  _id: "logo-1",
  mimeType: "image/svg+xml",
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" rx="8" fill="#2B6072"/><circle cx="30" cy="30" r="14" fill="#F5C26B"/></svg>',
  version: 1,
};

const noop = (): void => {};

// Held in constants: Biome's ARIA role lint reads a string literal `role` prop as an ARIA role.
const OWNER: ArtifactViewerRole = "owner";
const EDITOR: ArtifactViewerRole = "editor";
const VIEWER: ArtifactViewerRole = "viewer";

const Panel: React.FC<{children: React.ReactNode}> = ({children}) => (
  <Box border="default" maxWidth={380} rounding="md">
    {children}
  </Box>
);

/** Owner view: pick a version, and see what each action reports. */
export const ArtifactViewerDemo: React.FC = (): React.ReactElement => {
  const [current, setCurrent] = useState<ArtifactViewerVersion>(VERSIONS[2]);
  const [lastAction, setLastAction] = useState("No action yet.");
  const onSelectVersion = useCallback((version: ArtifactViewerVersion): void => {
    setCurrent(version);
    setLastAction(`Showing version ${version.version}.`);
  }, []);
  const onDownload = useCallback((version: ArtifactViewerVersion): void => {
    setLastAction(`Download version ${version.version}.`);
  }, []);
  const onRevise = useCallback((): void => setLastAction("Revise pressed."), []);
  const onShare = useCallback(async (payload: ShareArtifactPayload): Promise<void> => {
    setLastAction(describeShare(payload));
  }, []);
  const onClose = useCallback((): void => setLastAction("Close pressed."), []);
  return (
    <Box gap={3}>
      <Panel>
        <ArtifactViewer
          artifact={{...POSTER, currentVersion: current}}
          onClose={onClose}
          onDownload={onDownload}
          onRevise={onRevise}
          onSelectVersion={onSelectVersion}
          onShare={onShare}
          role={OWNER}
          versions={VERSIONS}
        />
      </Panel>
      <Text>{lastAction}</Text>
    </Box>
  );
};

/** A viewer can only download. */
export const ArtifactViewerViewOnly: React.FC = (): React.ReactElement => (
  <Panel>
    <ArtifactViewer
      artifact={{...POSTER, characters: undefined, templateName: undefined}}
      onDownload={noop}
      onRevise={noop}
      onSelectVersion={noop}
      role={VIEWER}
      versions={VERSIONS}
    />
  </Panel>
);

/** An SVG artifact draws with SvgFrame. */
export const ArtifactViewerSvg: React.FC = (): React.ReactElement => (
  <Panel>
    <ArtifactViewer
      artifact={{
        _id: "logo",
        currentVersion: LOGO_VERSION,
        kind: "svg",
        name: "Team logo",
        templateName: "Badge",
        visibility: "restricted",
      }}
      onDownload={noop}
      onRevise={noop}
      onSelectVersion={noop}
      role={EDITOR}
      versions={[LOGO_VERSION]}
    />
  </Panel>
);

/** Loading and no-versions states. */
export const ArtifactViewerStates: React.FC = (): React.ReactElement => (
  <Box gap={4}>
    <Panel>
      <ArtifactViewer
        artifact={POSTER}
        loading
        onDownload={noop}
        onSelectVersion={noop}
        role={OWNER}
        versions={VERSIONS}
      />
    </Panel>
    <Panel>
      <ArtifactViewer
        artifact={{...POSTER, currentVersion: undefined}}
        onDownload={noop}
        onSelectVersion={noop}
        role={OWNER}
        versions={[]}
      />
    </Panel>
  </Box>
);

/** The share modal on its own: a workspace artifact, and a personal one with no visibility choice. */
export const ShareArtifactModalDemo: React.FC = (): React.ReactElement => {
  const [open, setOpen] = useState<"workspace" | "personal" | undefined>(undefined);
  const [lastAction, setLastAction] = useState("Nothing saved yet.");
  const onSave = useCallback(async (payload: ShareArtifactPayload): Promise<void> => {
    setLastAction(describeShare(payload));
  }, []);
  const onDismiss = useCallback((): void => setOpen(undefined), []);
  const openWorkspace = useCallback((): void => setOpen("workspace"), []);
  const openPersonal = useCallback((): void => setOpen("personal"), []);
  return (
    <Box gap={3}>
      <Box direction="row" gap={2} wrap>
        <Button onClick={openWorkspace} text="Share workspace artifact" variant="primary" />
        <Button onClick={openPersonal} text="Share personal artifact" variant="secondary" />
      </Box>
      <Text>{lastAction}</Text>
      <ShareArtifactModal
        artifact={open === "personal" ? PERSONAL_POSTER : POSTER}
        onDismiss={onDismiss}
        onSave={onSave}
        visible={open !== undefined}
      />
    </Box>
  );
};

/** A save the server rejects: the error shows in the modal and the modal stays open. */
export const ShareArtifactModalError: React.FC = (): React.ReactElement => {
  const [isOpen, setIsOpen] = useState(false);
  const onSave = useCallback(async (): Promise<void> => {
    throw Object.assign(new Error("Request failed"), {
      data: {title: "Couldn't share with that email"},
    });
  }, []);
  const onDismiss = useCallback((): void => setIsOpen(false), []);
  const onOpen = useCallback((): void => setIsOpen(true), []);
  return (
    <Box gap={3}>
      <Button onClick={onOpen} text="Share" variant="primary" />
      <ShareArtifactModal
        artifact={POSTER}
        onDismiss={onDismiss}
        onSave={onSave}
        visible={isOpen}
      />
    </Box>
  );
};
