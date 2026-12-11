import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Accordion, Text, Unifier} from "@terreno/ui";
import {act, fireEvent, waitFor} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {resetSectionCollapseStoreForTests, useSectionCollapse} from "./sectionCollapseStore";

const SECTION_COLLAPSE_STORAGE_KEY = "terreno.aiObservability.collapsedSections";

const Section: React.FC<{id: string}> = ({id}) => {
  const collapse = useSectionCollapse();
  return (
    <Accordion
      isCollapsed={collapse.isCollapsed(id)}
      onToggle={collapse.onToggle(id)}
      testID={`section-${id}`}
      title={id}
    >
      <Text testID={`body-${id}`}>body</Text>
    </Accordion>
  );
};

describe("sectionCollapseStore", () => {
  let stored: unknown = null;
  let getItem: ReturnType<typeof spyOn>;
  let setItem: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetSectionCollapseStoreForTests();
    stored = null;
    getItem = spyOn(Unifier.storage, "getItem").mockImplementation(async () => stored);
    setItem = spyOn(Unifier.storage, "setItem").mockImplementation(async (_key, value) => {
      stored = value;
    });
  });

  afterEach(() => {
    getItem.mockRestore();
    setItem.mockRestore();
  });

  it("starts every section open", async () => {
    const view = renderWithTheme(<Section id="trace.input" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.getByTestId("body-trace.input")).toBeTruthy();
  });

  it("saves a closed section and opens the next view with it closed", async () => {
    const first = renderWithTheme(<Section id="trace.input" />);
    fireEvent.press(first.getByTestId("section-trace.input.toggle"));
    expect(first.queryByTestId("body-trace.input")).toBeNull();
    expect(setItem).toHaveBeenCalledWith(SECTION_COLLAPSE_STORAGE_KEY, {"trace.input": true});
    first.unmount();

    const next = renderWithTheme(<Section id="trace.input" />);
    expect(next.queryByTestId("body-trace.input")).toBeNull();
  });

  it("restores saved state from storage after a reload", async () => {
    stored = {junk: "x", "trace.output": true};
    const view = renderWithTheme(
      <>
        <Section id="trace.output" />
        <Section id="trace.input" />
      </>
    );
    await waitFor(() => {
      expect(view.queryByTestId("body-trace.output")).toBeNull();
    });
    expect(view.getByTestId("body-trace.input")).toBeTruthy();
  });

  it("keeps two toggles in a row instead of the second overwriting the first", () => {
    const view = renderWithTheme(
      <>
        <Section id="a" />
        <Section id="b" />
      </>
    );
    fireEvent.press(view.getByTestId("section-a.toggle"));
    fireEvent.press(view.getByTestId("section-b.toggle"));
    expect(stored).toEqual({a: true, b: true});
  });

  it("ignores a stored value that is not an object", async () => {
    stored = ["bad"];
    const view = renderWithTheme(<Section id="trace.input" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.getByTestId("body-trace.input")).toBeTruthy();
  });

  it("keeps working when storage fails", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    getItem.mockImplementation(async () => {
      throw new Error("read failed");
    });
    setItem.mockImplementation(async () => {
      throw new Error("write failed");
    });
    const view = renderWithTheme(<Section id="trace.input" />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.press(view.getByTestId("section-trace.input.toggle"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.queryByTestId("body-trace.input")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
