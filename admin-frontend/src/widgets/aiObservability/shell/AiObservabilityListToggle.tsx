import {Box, Button} from "@terreno/ui";
import React from "react";

export interface AiObservabilityListToggleProps {
  active: "sessions" | "traces";
  onOpenSessions: () => void;
  onOpenTraces: () => void;
  sessionsTestID: string;
  tracesTestID: string;
}

/** Switches between the Traces and Sessions lists; the active list is the primary button. */
export const AiObservabilityListToggle: React.FC<AiObservabilityListToggleProps> = ({
  active,
  onOpenSessions,
  onOpenTraces,
  sessionsTestID,
  tracesTestID,
}) => {
  return (
    <Box alignItems="center" direction="row" gap={2}>
      <Button
        onClick={onOpenTraces}
        size="sm"
        testID={tracesTestID}
        text="Traces"
        variant={active === "traces" ? "primary" : "outline"}
      />
      <Button
        onClick={onOpenSessions}
        size="sm"
        testID={sessionsTestID}
        text="Sessions"
        variant={active === "sessions" ? "primary" : "outline"}
      />
    </Box>
  );
};
