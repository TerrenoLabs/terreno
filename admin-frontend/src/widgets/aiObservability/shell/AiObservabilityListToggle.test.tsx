import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {AiObservabilityListToggle} from "./AiObservabilityListToggle";

describe("AiObservabilityListToggle", () => {
  it("calls the matching handler for each button", async () => {
    const onOpenSessions = mock((): void => undefined);
    const onOpenTraces = mock((): void => undefined);
    const view = renderWithTheme(
      <AiObservabilityListToggle
        active="traces"
        onOpenSessions={onOpenSessions}
        onOpenTraces={onOpenTraces}
        sessionsTestID="s"
        tracesTestID="t"
      />
    );
    await act(async () => {
      fireEvent.press(view.getByTestId("s"));
      fireEvent.press(view.getByTestId("t"));
      await Promise.resolve();
    });
    expect(onOpenSessions).toHaveBeenCalledTimes(1);
    expect(onOpenTraces).toHaveBeenCalledTimes(1);
  });
});
