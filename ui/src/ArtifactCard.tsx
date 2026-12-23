import type React from "react";

import {Box} from "./Box";
import {Image} from "./Image";
import {Text} from "./Text";

export interface ArtifactCardProps {
  artifactId: string;
  /** Short-lived URL for a thumbnail. The card shows no thumbnail without one. */
  displayUrl?: string;
  /** Artifact kind, such as `image`. Omitted when the source does not say. */
  kind?: string;
  name: string;
  /** Opens the artifact. Without it the card is not pressable. */
  onPress?: () => void;
  /** 1-based version number shown as `v<n>`. */
  version?: number;
}

const THUMBNAIL_HEIGHT = 110;
const CARD_MAX_WIDTH = 280;

const metaLine = ({kind, version}: {kind?: string; version?: number}): string | undefined => {
  const parts: string[] = [];
  if (kind) {
    parts.push(kind);
  }
  if (version !== undefined) {
    parts.push(`v${version}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
};

/** A small card for an artifact in a chat reply: thumbnail, name, kind and version. */
export const ArtifactCard: React.FC<ArtifactCardProps> = ({
  artifactId,
  displayUrl,
  kind,
  name,
  onPress,
  version,
}) => {
  const meta = metaLine({kind, version});
  const pressProps = onPress
    ? {
        accessibilityHint: "Opens the artifact viewer",
        accessibilityLabel: `Open ${name}`,
        onClick: onPress,
      }
    : {};
  // A clickable Box moves its testID to the pressable, so the id sits on the inner content.
  return (
    <Box {...pressProps} maxWidth={CARD_MAX_WIDTH} width="100%">
      <Box
        border="default"
        gap={2}
        overflow="hidden"
        padding={3}
        rounding="md"
        testID={`gpt-artifact-card-${artifactId}`}
      >
        <Box direction="row" gap={1} wrap>
          <Box flex="shrink" maxWidth="100%">
            <Text bold size="sm">
              {name}
            </Text>
          </Box>
          {meta ? (
            <Text color="secondaryLight" size="sm">
              {meta}
            </Text>
          ) : null}
        </Box>
        {displayUrl ? (
          <Image
            alt={name}
            fit="cover"
            fullWidth
            src={displayUrl}
            style={{height: THUMBNAIL_HEIGHT, width: "100%"}}
          />
        ) : null}
      </Box>
    </Box>
  );
};
