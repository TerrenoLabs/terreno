import {Box, Button, type GPTChatArtifactRef, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useMemo, useState} from "react";

import {type ArtifactResponse, errorText} from "@/lib/artifacts";
import {useArtifactsRenderMutation, useGetGptArtifactsByIdQuery} from "@/store/apiSdk";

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

interface ArtifactDetailsProps {
  artifactId: string;
  onOpen: (ref: GPTChatArtifactRef) => void;
}

/** Under the chat's artifact viewer: a character's appearance and a template's fields. */
export const ArtifactDetails: React.FC<ArtifactDetailsProps> = ({artifactId, onOpen}) => {
  const {data} = useGetGptArtifactsByIdQuery(artifactId);
  // The API serializes the artifact with its current version and variables.
  const artifact = data as unknown as ArtifactResponse | undefined;

  const handleRendered = useCallback(
    (rendered: ArtifactResponse): void => {
      onOpen({artifactId: rendered._id, kind: rendered.kind, name: rendered.name});
    },
    [onOpen]
  );

  // The viewer above shows loading and errors for the same artifact.
  if (!artifact) {
    return null;
  }

  return (
    <Box gap={2} paddingY={2}>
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
        // Keyed by version too, so a revised template shows its new fields and defaults.
        <TemplateRenderForm
          key={`${artifact._id}-${artifact.currentVersion?._id ?? ""}`}
          onRendered={handleRendered}
          template={artifact}
        />
      ) : null}
    </Box>
  );
};
