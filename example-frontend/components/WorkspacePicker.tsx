import {Box, SelectField, Text} from "@terreno/ui";
import type React from "react";
import {useCallback, useMemo} from "react";

import type {WorkspaceOption} from "@/hooks/useWorkspace";

/** SelectField needs a non-empty value for Personal, which has no organization id. */
const PERSONAL_VALUE = "personal";

interface WorkspacePickerProps {
  onChange: (organizationId: string | null) => void;
  options: WorkspaceOption[];
  testID: string;
  value: string | null;
}

/** Picks **Personal** or one of the user's organizations as the current workspace. */
export const WorkspacePicker: React.FC<WorkspacePickerProps> = ({
  onChange,
  options,
  testID,
  value,
}) => {
  const selectOptions = useMemo(
    () =>
      options.map((option) => ({
        label: option.name,
        value: option.id ?? PERSONAL_VALUE,
      })),
    [options]
  );

  const handleChange = useCallback(
    (next: string): void => {
      onChange(next && next !== PERSONAL_VALUE ? next : null);
    },
    [onChange]
  );

  return (
    <Box gap={1}>
      <Text bold size="sm">
        Workspace
      </Text>
      {/* On web the picker drops the field's testID, so the trigger's wrapper carries it. */}
      <Box testID={testID}>
        <SelectField
          onChange={handleChange}
          options={selectOptions}
          placeholder="Workspace"
          requireValue
          value={value ?? PERSONAL_VALUE}
        />
      </Box>
    </Box>
  );
};
