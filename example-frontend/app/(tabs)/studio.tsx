import {useSession} from "@terreno/syncdb/auth";
import {
  ArtifactViewer,
  type ArtifactViewerVersion,
  Box,
  Button,
  Heading,
  isSupportedDesktopWidth,
  SegmentedControl,
  type ShareArtifactPayload,
  Spinner,
  Text,
  TextField,
} from "@terreno/ui";
import type React from "react";
import {useCallback, useEffect, useMemo, useState} from "react";
import {useWindowDimensions} from "react-native";
import {useSafeAreaInsets} from "react-native-safe-area-context";

import {WorkspacePicker} from "@/components/WorkspacePicker";
import {useWorkspace} from "@/hooks/useWorkspace";
import {
  type ArtifactKind,
  type ArtifactResponse,
  artifactRoleFor,
  downloadArtifactVersion,
  toViewerArtifact,
  toViewerVersions,
} from "@/lib/artifacts";
import {
  useArtifactsRenderMutation,
  useArtifactsShareMutation,
  useArtifactsVersionsQuery,
  useGetAuthMeQuery,
  useGetGptArtifactsByIdQuery,
  useGetGptArtifactsQuery,
} from "@/store/apiSdk";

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
const PANEL_WIDTH = 420;

/** Server error text, or a fallback when the request never reached the server. */
const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const ArtifactRow: React.FC<{
  artifact: ArtifactResponse;
  isSelected: boolean;
  onOpen: (id: string) => void;
}> = ({artifact, isSelected, onOpen}) => {
  const handlePress = useCallback((): void => {
    onOpen(artifact._id);
  }, [artifact._id, onOpen]);
  const version = artifact.currentVersion?.version;
  return (
    <Box
      accessibilityHint="Opens the artifact"
      accessibilityLabel={`${artifact.name}, ${KIND_LABELS[artifact.kind]}`}
      border={isSelected ? "focus" : "default"}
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

/** One field per template variable plus the new design's name; Render makes the design. */
const TemplateRenderForm: React.FC<{
  onRendered: (artifact: ArtifactResponse) => void;
  template: ArtifactResponse;
}> = ({onRendered, template}) => {
  const variables = useMemo(() => template.variables ?? [], [template.variables]);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(variables.map((variable) => [variable.name, variable.default ?? ""]))
  );
  const [name, setName] = useState("");
  const [render, {isLoading}] = useArtifactsRenderMutation();
  const [renderError, setRenderError] = useState<string | undefined>(undefined);

  const handleValueChange = useCallback((variableName: string, value: string): void => {
    setValues((previous) => ({...previous, [variableName]: value}));
  }, []);

  const handleRender = useCallback(async (): Promise<void> => {
    setRenderError(undefined);
    try {
      const rendered = await render({
        body: {name: name.trim(), values},
        id: template._id,
      }).unwrap();
      onRendered(rendered);
    } catch (error) {
      console.warn("Failed to render template", error);
      setRenderError(errorText(error, "Couldn't render this template"));
    }
  }, [name, onRendered, render, template._id, values]);

  return (
    <Box gap={3} paddingX={4} paddingY={2} testID="studio-render-form">
      <Text bold>Fill in the template</Text>
      {variables.map((variable) => (
        <TextField
          helperText={
            variable.kind === "character"
              ? "A character's name"
              : variable.kind === "color"
                ? "A color such as #336699"
                : undefined
          }
          key={variable.name}
          onChange={(value) => handleValueChange(variable.name, value)}
          testID={`studio-render-var-${variable.name}`}
          title={variable.label}
          value={values[variable.name] ?? ""}
        />
      ))}
      <TextField
        helperText="The new design is saved under this name"
        onChange={setName}
        testID="studio-render-name"
        title="Name"
        value={name}
      />
      {renderError ? <Text color="error">{renderError}</Text> : null}
      <Box direction="row">
        <Button
          disabled={!name.trim()}
          iconName="wand-magic-sparkles"
          loading={isLoading}
          onClick={handleRender}
          testID="studio-render-submit"
          text="Render"
        />
      </Box>
    </Box>
  );
};

/** The open artifact: the shared viewer, a character's appearance, and a template's Render form. */
const ArtifactDetail: React.FC<{
  artifactId: string;
  meId?: string;
  onClose: () => void;
  onOpen: (id: string) => void;
  workspaceName?: string;
}> = ({artifactId, meId, onClose, onOpen, workspaceName}) => {
  const artifactQuery = useGetGptArtifactsByIdQuery(artifactId);
  const versionsQuery = useArtifactsVersionsQuery(artifactId);
  const [share] = useArtifactsShareMutation();
  const [selectedVersionId, setSelectedVersionId] = useState<string | undefined>(undefined);
  // The API serializes the artifact with its current version and access emails.
  const artifact = artifactQuery.data as unknown as ArtifactResponse | undefined;
  const versions = useMemo(() => toViewerVersions(versionsQuery.data), [versionsQuery.data]);

  // A newly opened artifact starts on its current version.
  useEffect(() => {
    setSelectedVersionId(undefined);
  }, [artifactId]);

  const handleSelectVersion = useCallback((version: ArtifactViewerVersion): void => {
    setSelectedVersionId(version._id);
  }, []);

  const handleDownload = useCallback(
    (version: ArtifactViewerVersion): void => {
      downloadArtifactVersion({name: artifact?.name ?? "artifact", version});
    },
    [artifact?.name]
  );

  const handleShare = useCallback(
    async (payload: ShareArtifactPayload): Promise<void> => {
      await share({
        body: {
          access: payload.access,
          // Personal artifacts have no workspace to be visible in.
          ...(artifact?.organizationId ? {visibility: payload.visibility} : {}),
        },
        id: artifactId,
      }).unwrap();
    },
    [artifact?.organizationId, artifactId, share]
  );

  const handleRetry = useCallback((): void => {
    void artifactQuery.refetch();
    void versionsQuery.refetch();
  }, [artifactQuery, versionsQuery]);

  const handleRendered = useCallback(
    (rendered: ArtifactResponse): void => {
      onOpen(rendered._id);
    },
    [onOpen]
  );

  if (artifactQuery.isError) {
    return (
      <Box gap={3} padding={4}>
        <Text color="error">{errorText(artifactQuery.error, "Couldn't load this artifact")}</Text>
        <Box direction="row" gap={2}>
          <Button onClick={handleRetry} text="Retry" variant="secondary" />
          <Button onClick={onClose} text="Close" variant="ghost" />
        </Box>
      </Box>
    );
  }

  if (!artifact) {
    return (
      <Box alignItems="center" padding={6}>
        <Spinner />
      </Box>
    );
  }

  const viewerArtifact = toViewerArtifact({artifact, workspaceName});
  const shownVersion =
    versions.find((version) => version._id === selectedVersionId) ?? viewerArtifact.currentVersion;

  return (
    <Box gap={2} paddingY={2}>
      <ArtifactViewer
        artifact={{...viewerArtifact, currentVersion: shownVersion}}
        onClose={onClose}
        onDownload={handleDownload}
        onSelectVersion={handleSelectVersion}
        onShare={handleShare}
        role={artifactRoleFor({artifact, userId: meId})}
        versions={versions}
      />
      {artifact.appearance ? (
        <Box gap={1} paddingX={4}>
          <Text bold size="sm">
            Appearance
          </Text>
          <Text>{artifact.appearance}</Text>
        </Box>
      ) : null}
      {artifact.description ? (
        <Box paddingX={4}>
          <Text color="secondaryLight">{artifact.description}</Text>
        </Box>
      ) : null}
      {artifact.kind === "template" ? (
        // Keyed so another template starts from its own defaults.
        <TemplateRenderForm key={artifact._id} onRendered={handleRendered} template={artifact} />
      ) : null}
    </Box>
  );
};

/**
 * Studio: the artifact library for the picked workspace (Personal or an organization). Filters
 * narrow it to images, designs, templates or characters; pressing one opens it in a side panel
 * at the desktop floor and in a full-screen sheet below it.
 */
const StudioScreen: React.FC = () => {
  const insets = useSafeAreaInsets();
  const {width} = useWindowDimensions();
  const isDesktopLayout = isSupportedDesktopWidth({width});
  const {userId} = useSession();
  const workspace = useWorkspace();
  const [filterIndex, setFilterIndex] = useState(0);
  const [openArtifactId, setOpenArtifactId] = useState<string | undefined>(undefined);
  const {data: me} = useGetAuthMeQuery(undefined, {skip: !userId});

  const listQuery = useGetGptArtifactsQuery(
    {limit: LIST_LIMIT, sort: "-created"},
    {skip: !userId || workspace.isLoading}
  );
  // The list route serializes each artifact with its current version.
  const artifacts = (listQuery.data?.data ?? []) as unknown as ArtifactResponse[];
  const filterKind = FILTERS[filterIndex]?.kind;
  const shownArtifacts = filterKind
    ? artifacts.filter((artifact) => artifact.kind === filterKind)
    : artifacts;

  const handleWorkspaceChange = useCallback(
    (organizationId: string | null): void => {
      setOpenArtifactId(undefined);
      workspace.setWorkspaceId(organizationId);
    },
    [workspace]
  );

  const handleRetry = useCallback((): void => {
    void listQuery.refetch();
  }, [listQuery]);

  const handleClose = useCallback((): void => {
    setOpenArtifactId(undefined);
  }, []);

  const renderList = (): React.ReactElement => {
    if (listQuery.isError) {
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
            Ask AI for an image, a design, a template or a character, and it is saved here.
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
          <ArtifactRow
            artifact={artifact}
            isSelected={artifact._id === openArtifactId}
            key={artifact._id}
            onOpen={setOpenArtifactId}
          />
        ))}
      </Box>
    );
  };

  const detail = openArtifactId ? (
    <ArtifactDetail
      artifactId={openArtifactId}
      meId={me?._id}
      onClose={handleClose}
      onOpen={setOpenArtifactId}
      workspaceName={workspace.workspaceName}
    />
  ) : null;

  return (
    <Box flex="grow" testID="studio-screen">
      <Box
        // Theme padding cannot include the safe-area inset, so top padding is inline.
        dangerouslySetInlineStyle={{__style: {paddingTop: insets.top + 16}}}
        gap={3}
        paddingX={4}
      >
        <Box alignItems="end" direction="row" gap={4} justifyContent="between" wrap>
          <Heading size="lg">Studio</Heading>
          <Box maxWidth={320} width="100%">
            <WorkspacePicker
              onChange={handleWorkspaceChange}
              options={workspace.options}
              testID="studio-workspace-picker"
              value={workspace.workspaceId}
            />
          </Box>
        </Box>
        <Box maxWidth={640} width="100%">
          <SegmentedControl
            items={FILTERS.map((filter) => filter.label)}
            onChange={setFilterIndex}
            selectedIndex={filterIndex}
            testID="studio-filter"
          />
        </Box>
      </Box>
      <Box direction="row" flex="grow">
        <Box flex="grow" scroll>
          {renderList()}
        </Box>
        {detail && isDesktopLayout ? (
          <Box
            border="default"
            color="base"
            scroll
            testID="studio-viewer-panel"
            width={PANEL_WIDTH}
          >
            {detail}
          </Box>
        ) : null}
      </Box>
      {detail && !isDesktopLayout ? (
        <Box
          bottom
          color="base"
          left
          position="absolute"
          right
          scroll
          testID="studio-viewer-sheet"
          top
          zIndex={10}
        >
          <Box
            dangerouslySetInlineStyle={{__style: {paddingTop: insets.top}}}
            direction="row"
            paddingX={4}
            paddingY={2}
          >
            <Button
              accessibilityLabel="Back to Studio"
              iconName="chevron-left"
              onClick={handleClose}
              testID="studio-viewer-sheet-back"
              text="Back"
              variant="ghost"
            />
          </Box>
          {detail}
        </Box>
      ) : null}
    </Box>
  );
};

export default StudioScreen;
