import type React from "react";
import {useCallback, useState} from "react";

import {Badge} from "./Badge";
import {Box} from "./Box";
import {Button} from "./Button";
import {DismissButton} from "./DismissButton";
import {Heading} from "./Heading";
import {Image} from "./Image";
import {
  type ShareArtifactAccessEntry,
  ShareArtifactModal,
  type ShareArtifactPayload,
} from "./ShareArtifactModal";
import {Spinner} from "./Spinner";
import {SvgFrame} from "./SvgFrame";
import {Text} from "./Text";

/** What the signed-in user may do with an artifact. */
export type ArtifactViewerRole = "viewer" | "editor" | "owner";

/** Who can see an artifact besides the people on its access list. */
export type ArtifactViewerVisibility = "workspace" | "restricted";

/** One saved version of an artifact. */
export interface ArtifactViewerVersion {
  _id: string;
  /** Short-lived URL for the file. Missing after the URL expired and was not re-signed. */
  displayUrl?: string;
  mimeType: string;
  /** Sanitized markup for `image/svg+xml` versions; drawn with `SvgFrame` instead of `displayUrl`. */
  svg?: string;
  /** 1-based version number. */
  version: number;
}

/** The artifact shown in the viewer. */
export interface ArtifactViewerArtifact {
  _id: string;
  /** People the artifact is shared with, shown and edited in the share modal. */
  access?: ShareArtifactAccessEntry[];
  /** Names of the characters the artifact was made with. */
  characters?: string[];
  /** The version on screen. Missing when the artifact has no versions. */
  currentVersion?: ArtifactViewerVersion;
  kind: string;
  name: string;
  /** Set for workspace artifacts; personal artifacts have none and hide the visibility choice. */
  organizationId?: string | null;
  /** Name of the SVG template the artifact was rendered from. */
  templateName?: string;
  visibility: ArtifactViewerVisibility;
  /** Organization name shown in the role line for `workspace` artifacts. */
  workspaceName?: string;
}

export interface ArtifactViewerProps {
  artifact: ArtifactViewerArtifact;
  /** Show a spinner in place of the image while the artifact loads. */
  loading?: boolean;
  /** Shows a close control in the header when set. */
  onClose?: () => void;
  /** Called with the version on screen. Available to every role. */
  onDownload: (version: ArtifactViewerVersion) => void;
  /** Shows **Revise** for editors and owners when set. */
  onRevise?: () => void;
  /** Called with the pressed version from the version strip. */
  onSelectVersion: (version: ArtifactViewerVersion) => void;
  /**
   * Shows **Share** for owners when set. Share opens the share modal; Save calls this with the
   * visibility and access list. Reject to show the error in the modal and keep it open.
   */
  onShare?: (payload: ShareArtifactPayload) => Promise<void>;
  role: ArtifactViewerRole;
  /** Every version, oldest first. The strip shows when there is more than one. */
  versions: ArtifactViewerVersion[];
}

const SVG_MIME_TYPE = "image/svg+xml";
const IMAGE_HEIGHT = 280;

const detailsLine = (artifact: ArtifactViewerArtifact): string | undefined => {
  const parts: string[] = [];
  if (artifact.characters && artifact.characters.length > 0) {
    parts.push(`Characters: ${artifact.characters.join(", ")}`);
  }
  if (artifact.templateName) {
    parts.push(`Template: ${artifact.templateName}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
};

const roleLine = (artifact: ArtifactViewerArtifact, role: ArtifactViewerRole): string => {
  const access = role === "viewer" ? "You can view only" : "You can edit";
  if (artifact.visibility === "workspace") {
    const workspace = artifact.workspaceName ?? "the workspace";
    return `${access} · Visible to everyone in ${workspace}`;
  }
  return `${access} · Only people listed can see it`;
};

const ArtifactImage: React.FC<{name: string; version: ArtifactViewerVersion}> = ({
  name,
  version,
}) => {
  if (version.mimeType === SVG_MIME_TYPE && version.svg) {
    return <SvgFrame alt={name} svg={version.svg} testID="artifact-viewer-svg" />;
  }
  if (!version.displayUrl) {
    return (
      <Box alignItems="center" color="neutralLight" height={IMAGE_HEIGHT} justifyContent="center">
        <Text color="secondaryLight">Preview unavailable</Text>
      </Box>
    );
  }
  return (
    <Box testID="artifact-viewer-image">
      <Image
        alt={name}
        fit="contain"
        fullWidth
        src={version.displayUrl}
        style={{height: IMAGE_HEIGHT, width: "100%"}}
      />
    </Box>
  );
};

const VersionStrip: React.FC<{
  currentVersionId?: string;
  onSelectVersion: (version: ArtifactViewerVersion) => void;
  versions: ArtifactViewerVersion[];
}> = ({currentVersionId, onSelectVersion, versions}) => {
  if (versions.length < 2) {
    return null;
  }
  return (
    <Box alignItems="center" direction="row" gap={2} wrap>
      <Text color="secondaryLight" size="sm">
        Versions
      </Text>
      {versions.map((version) => (
        <Button
          accessibilityLabel={`Version ${version.version}`}
          key={version._id}
          onClick={() => onSelectVersion(version)}
          size="sm"
          testID={`artifact-viewer-version-${version.version}`}
          text={`v${version.version}`}
          variant={version._id === currentVersionId ? "primary" : "outline"}
        />
      ))}
    </Box>
  );
};

/**
 * One artifact: its name and kind, the current image, a version strip, what it was made from,
 * and what the signed-in user may do with it. Download is open to every role, Revise to editors
 * and owners, and Share to owners.
 */
export const ArtifactViewer: React.FC<ArtifactViewerProps> = ({
  artifact,
  loading = false,
  onClose,
  onDownload,
  onRevise,
  onSelectVersion,
  onShare,
  role,
  versions,
}) => {
  const {currentVersion} = artifact;
  const details = detailsLine(artifact);
  const canRevise = Boolean(onRevise) && (role === "editor" || role === "owner");
  const canShare = Boolean(onShare) && role === "owner";

  const handleDownload = useCallback((): void => {
    if (currentVersion) {
      onDownload(currentVersion);
    }
  }, [currentVersion, onDownload]);

  const handleRevise = useCallback((): void => {
    onRevise?.();
  }, [onRevise]);

  const [isShareOpen, setIsShareOpen] = useState(false);

  const handleShare = useCallback((): void => {
    setIsShareOpen(true);
  }, []);

  const handleShareDismiss = useCallback((): void => {
    setIsShareOpen(false);
  }, []);

  const handleShareSave = useCallback(
    async (payload: ShareArtifactPayload): Promise<void> => {
      await onShare?.(payload);
    },
    [onShare]
  );

  const renderBody = (): React.ReactElement => {
    if (loading) {
      return (
        <Box alignItems="center" height={IMAGE_HEIGHT} justifyContent="center">
          <Spinner />
        </Box>
      );
    }
    if (!currentVersion) {
      return <Text color="error">This artifact has no versions</Text>;
    }
    return <ArtifactImage name={artifact.name} version={currentVersion} />;
  };

  return (
    <Box gap={3} padding={4} testID="artifact-viewer" width="100%">
      <Box alignItems="center" direction="row" gap={2}>
        <Box alignItems="center" direction="row" flex="grow" gap={2}>
          <Box flex="shrink">
            <Heading size="sm">{artifact.name}</Heading>
          </Box>
          <Badge status="neutral" value={artifact.kind} />
        </Box>
        {onClose ? (
          <DismissButton
            accessibilityHint="Closes the artifact viewer"
            accessibilityLabel="Close"
            onClick={onClose}
          />
        ) : null}
      </Box>
      {renderBody()}
      {!loading && currentVersion ? (
        <VersionStrip
          currentVersionId={currentVersion._id}
          onSelectVersion={onSelectVersion}
          versions={versions}
        />
      ) : null}
      {details ? (
        <Text color="secondaryLight" size="sm">
          {details}
        </Text>
      ) : null}
      <Text color="secondaryLight" size="sm">
        {roleLine(artifact, role)}
      </Text>
      <Box direction="row" gap={2} wrap>
        <Button
          disabled={!currentVersion?.displayUrl && !currentVersion?.svg}
          iconName="download"
          onClick={handleDownload}
          testID="artifact-viewer-download"
          text="Download"
          variant="secondary"
        />
        {canRevise ? (
          <Button
            iconName="pen"
            onClick={handleRevise}
            testID="artifact-viewer-revise"
            text="Revise"
            variant="secondary"
          />
        ) : null}
        {canShare ? (
          <Button
            iconName="share"
            onClick={handleShare}
            testID="artifact-viewer-share"
            text="Share"
            variant="primary"
          />
        ) : null}
      </Box>
      {canShare ? (
        <ShareArtifactModal
          artifact={artifact}
          onDismiss={handleShareDismiss}
          onSave={handleShareSave}
          visible={isShareOpen}
        />
      ) : null}
    </Box>
  );
};
