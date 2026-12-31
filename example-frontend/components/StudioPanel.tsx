import {useSession} from "@terreno/syncdb/auth";
import {
  Box,
  Button,
  DismissButton,
  type GPTChatArtifactRef,
  Heading,
  SelectField,
  Spinner,
  Text,
} from "@terreno/ui";
import type React from "react";
import {useCallback, useEffect, useRef, useState} from "react";

import {useWorkspace} from "@/hooks/useWorkspace";
import {type ArtifactKind, type ArtifactResponse, errorText} from "@/lib/artifacts";
import {useGetGptArtifactsQuery} from "@/store/apiSdk";

/** Filters above the list; `kind` undefined shows every artifact. */
const FILTERS: {kind?: ArtifactKind; label: string}[] = [
  {label: "All"},
  {kind: "image", label: "Images"},
  {kind: "design", label: "Designs"},
  {kind: "template", label: "Templates"},
  {kind: "character", label: "Characters"},
];

const KIND_LABELS: Record<ArtifactKind, string> = {
  character: "Character",
  design: "Design",
  image: "Image",
  template: "Template",
};

/** The library is one page: Studio is a browse surface, not an archive. */
const LIST_LIMIT = 200;
/** How often the open list looks for artifacts saved by teammates or in another tab. */
const LIST_REFRESH_MS = 15_000;

const ArtifactRow: React.FC<{
  artifact: ArtifactResponse;
  onOpen: (ref: GPTChatArtifactRef) => void;
}> = ({artifact, onOpen}) => {
  const handlePress = useCallback((): void => {
    onOpen({artifactId: artifact._id, kind: artifact.kind, name: artifact.name});
  }, [artifact._id, artifact.kind, artifact.name, onOpen]);
  const version = artifact.currentVersion?.version;
  return (
    <Box
      accessibilityHint="Opens the artifact"
      accessibilityLabel={`${artifact.name}, ${KIND_LABELS[artifact.kind]}`}
      border="default"
      color="base"
      onClick={handlePress}
      padding={3}
      rounding="md"
    >
      {/* A clickable Box suffixes its testID, so the row's stable testID sits on the content. */}
      <Box gap={1} testID={`studio-artifact-${artifact._id}`}>
        <Text bold>{artifact.name}</Text>
        <Text color="secondaryLight" size="sm">
          {version ? `${KIND_LABELS[artifact.kind]} · v${version}` : KIND_LABELS[artifact.kind]}
        </Text>
      </Box>
    </Box>
  );
};

interface StudioPanelProps {
  /** False while another tab covers the chat, so the list stops polling. */
  isActive: boolean;
  /** Shows the close control; the full-screen sheet has its own Back. */
  onClose?: () => void;
  onOpen: (ref: GPTChatArtifactRef) => void;
}

/**
 * Studio: the artifact library for the workspace picked above the chat, shown in the chat's right
 * side panel. Pressing an artifact opens it in the chat's viewer.
 */
export const StudioPanel: React.FC<StudioPanelProps> = ({isActive, onClose, onOpen}) => {
  const {userId} = useSession();
  const workspace = useWorkspace();
  const [filterIndex, setFilterIndex] = useState(0);
  const listQuery = useGetGptArtifactsQuery(
    {limit: LIST_LIMIT, sort: "-created"},
    {
      pollingInterval: isActive ? LIST_REFRESH_MS : undefined,
      skip: !userId || workspace.isLoading,
    }
  );
  const refetchListRef = useRef(listQuery.refetch);
  refetchListRef.current = listQuery.refetch;
  const wasActiveRef = useRef(isActive);

  // Tabs stay mounted, so coming back to the chat reloads the list; the first load is the query's own.
  useEffect(() => {
    if (isActive && !wasActiveRef.current) {
      void refetchListRef.current();
    }
    wasActiveRef.current = isActive;
  }, [isActive]);

  // The list route serializes each artifact with its current version.
  const artifacts = (listQuery.data?.data ?? []) as unknown as ArtifactResponse[];
  const filterKind = FILTERS[filterIndex]?.kind;
  const shownArtifacts = filterKind
    ? artifacts.filter((artifact) => artifact.kind === filterKind)
    : artifacts;

  const handleRetry = useCallback((): void => {
    void listQuery.refetch();
  }, [listQuery]);

  const renderList = (): React.ReactElement => {
    // A failed background refresh keeps the list already on screen.
    if (listQuery.isError && !listQuery.data) {
      return (
        <Box gap={3} padding={4} testID="studio-error">
          <Text color="error">{errorText(listQuery.error, "Couldn't load your artifacts")}</Text>
          <Box direction="row">
            <Button onClick={handleRetry} testID="studio-retry" text="Retry" variant="secondary" />
          </Box>
        </Box>
      );
    }
    if (!listQuery.data) {
      return (
        <Box alignItems="center" padding={6}>
          <Spinner />
        </Box>
      );
    }
    if (artifacts.length === 0) {
      return (
        <Box gap={2} padding={4} testID="studio-empty">
          <Text bold size="lg">
            No artifacts yet
          </Text>
          <Text color="secondaryLight">
            Ask in the chat for an image, a design, a template or a character, and it is saved here.
          </Text>
        </Box>
      );
    }
    if (shownArtifacts.length === 0) {
      return (
        <Box padding={4}>
          <Text color="secondaryLight">
            Nothing under {FILTERS[filterIndex]?.label ?? "this filter"} yet.
          </Text>
        </Box>
      );
    }
    return (
      <Box gap={2} padding={4}>
        {shownArtifacts.map((artifact) => (
          <ArtifactRow artifact={artifact} key={artifact._id} onOpen={onOpen} />
        ))}
      </Box>
    );
  };

  return (
    <Box testID="studio-panel">
      <Box gap={3} paddingX={4} paddingY={3}>
        <Box alignItems="center" direction="row" justifyContent="between">
          <Heading size="sm">Studio</Heading>
          {onClose ? (
            <DismissButton
              accessibilityHint="Closes Studio"
              accessibilityLabel="Close Studio"
              onClick={onClose}
            />
          ) : null}
        </Box>
        {/* On web the picker drops the field's testID, so its wrapper carries it. */}
        <Box testID="studio-filter">
          <SelectField
            onChange={(value) => setFilterIndex(Number(value))}
            options={FILTERS.map((filter, index) => ({label: filter.label, value: String(index)}))}
            requireValue
            value={String(filterIndex)}
          />
        </Box>
      </Box>
      {renderList()}
    </Box>
  );
};
