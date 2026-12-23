import {Box, Button, Text, ToggleButton, type ToggleButtonProps} from "@terreno/ui";
import type React from "react";
import {useState} from "react";

import {StorybookContainer} from "./StorybookContainer";

export const ToggleButtonDemo: React.FC<Partial<ToggleButtonProps>> = (props) => {
  return (
    <Box alignItems="center" justifyContent="center">
      <ToggleButton testID="demo-toggle-button" text="Toggle" {...props} />
    </Box>
  );
};

export const ToggleButtonStates: React.FC = () => {
  return (
    <StorybookContainer>
      <Box direction="column" gap={4}>
        <Box gap={2}>
          <Text bold>Initially inactive</Text>
          <ToggleButton testID="toggle-button-inactive" text="Toggle" />
          <Text size="sm">Click once to turn on.</Text>
        </Box>
        <Box gap={2}>
          <Text bold>Initially active</Text>
          <ToggleButton defaultValue testID="toggle-button-active" text="Toggle" />
          <Text size="sm">Click once to turn off.</Text>
        </Box>
        <Box gap={2}>
          <Text bold>Disabled</Text>
          <ToggleButton disabled testID="toggle-button-disabled" text="Toggle" />
          <Text size="sm">Cannot change selection.</Text>
        </Box>
        <Box gap={2}>
          <Text bold>Disabled and active</Text>
          <ToggleButton
            defaultValue
            disabled
            testID="toggle-button-disabled-active"
            text="Toggle"
          />
        </Box>
      </Box>
    </StorybookContainer>
  );
};

export const ToggleButtonIcon: React.FC = () => {
  return (
    <StorybookContainer>
      <Box direction="column" gap={2}>
        <Text bold>Icon on</Text>
        <ToggleButton showIcon testID="toggle-button-with-icon" text="Toggle" />
        <Text size="sm">Shows a check while active and no icon while inactive.</Text>
      </Box>
    </StorybookContainer>
  );
};

export const ToggleButtonControlled: React.FC = () => {
  const [isOn, setIsOn] = useState(false);

  return (
    <StorybookContainer>
      <Box direction="column" gap={3}>
        <ToggleButton
          onChange={setIsOn}
          testID="toggle-button-controlled"
          text="Notifications"
          value={isOn}
        />
        <Text testID="toggle-button-controlled-status">
          {isOn ? "Notifications are on." : "Notifications are off."}
        </Text>
        <Button
          onClick={() => setIsOn(false)}
          testID="toggle-button-reset"
          text="Reset from outside"
          variant="outline"
        />
      </Box>
    </StorybookContainer>
  );
};
