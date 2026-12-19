import {describe, expect, it, mock} from "bun:test";
import {fireEvent} from "@testing-library/react-native";

import {renderWithTheme} from "../test-utils";
import {Placement, type PlacementSpot} from "./Placement";

const PAGES = [{height: 792, imageUrl: "blob:page-0", width: 612}];
const PARTICIPANTS = [
  {email: "ada@example.com", id: "p1", name: "Ada"},
  {email: "bo@example.com", id: "p2", name: "Bo"},
];
const SPOTS: PlacementSpot[] = [
  {
    h: 0.05,
    id: "s1",
    label: "Sign here",
    page: 0,
    participantId: "p1",
    type: "signature",
    w: 0.2,
    x: 0.1,
    y: 0.1,
  },
  {
    h: 0.05,
    id: "s2",
    label: "Date",
    page: 0,
    participantId: "p2",
    type: "date",
    w: 0.2,
    x: 0.5,
    y: 0.5,
  },
  {
    h: 0.05,
    id: "s3",
    label: "Edge",
    page: 0,
    participantId: "p1",
    type: "text",
    w: 0.1,
    x: 0.9,
    y: 0.8,
  },
];

const setup = (overrides: Record<string, unknown> = {}) => {
  const onChange = mock((_spots: PlacementSpot[]) => {});
  const onZoomChange = mock((_zoom: number) => {});
  const view = renderWithTheme(
    <Placement
      onChange={onChange}
      onZoomChange={onZoomChange}
      pages={PAGES}
      participants={PARTICIPANTS}
      spots={SPOTS}
      zoom={1}
      {...overrides}
    />
  );
  return {onChange, onZoomChange, view};
};

const lastSpot = (onChange: ReturnType<typeof setup>["onChange"], id: string): PlacementSpot => {
  const calls = onChange.mock.calls;
  const spots = calls[calls.length - 1][0];
  return spots.find((s) => s.id === id) as PlacementSpot;
};

describe("Placement", () => {
  it("renders every page and a focusable spot per field labelled with its assignee and type", () => {
    const {view} = setup();
    expect(view.getByTestId("placement-page-0")).toBeTruthy();
    const spot = view.getByTestId("placement-spot-s1");
    expect(spot.props.accessibilityLabel).toContain("Ada");
    expect(spot.props.accessibilityLabel).toContain("signature");
    expect(spot.props.accessible).toBe(true);
    expect(view.getByTestId("placement-spot-s2").props.accessibilityLabel).toContain("Bo");
  });

  it("nudges a focused spot by 0.01 of the page with the arrow keys", () => {
    const {onChange, view} = setup();
    fireEvent(view.getByTestId("placement-spot-s1"), "keyDown", {
      nativeEvent: {key: "ArrowRight"},
      preventDefault: () => {},
    });
    expect(lastSpot(onChange, "s1").x).toBeCloseTo(0.11, 5);
    fireEvent(view.getByTestId("placement-spot-s1"), "keyDown", {
      nativeEvent: {key: "ArrowDown"},
      preventDefault: () => {},
    });
    expect(lastSpot(onChange, "s1").y).toBeCloseTo(0.11, 5);
  });

  it("keeps a nudged spot inside the page", () => {
    const {onChange, view} = setup();
    fireEvent(view.getByTestId("placement-spot-s3"), "keyDown", {
      nativeEvent: {key: "ArrowRight"},
      preventDefault: () => {},
    });
    const moved = onChange.mock.calls.length ? lastSpot(onChange, "s3") : SPOTS[2];
    expect(moved.x + moved.w).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("accepts a typed numeric position as the keyboard-free alternative", () => {
    const {onChange, view} = setup();
    fireEvent.changeText(view.getByTestId("placement-spot-s1-x-input"), "0.25");
    expect(lastSpot(onChange, "s1").x).toBeCloseTo(0.25, 5);
  });

  it("rejects a typed position that leaves the page and shows an error", () => {
    const {onChange, view} = setup();
    fireEvent.changeText(view.getByTestId("placement-spot-s1-x-input"), "0.95");
    expect(onChange).not.toHaveBeenCalled();
    expect(view.getByTestId("placement-spot-s1-error")).toBeTruthy();
  });

  it("rejects a typed position that overlaps another field", () => {
    const {onChange, view} = setup();
    fireEvent.changeText(view.getByTestId("placement-spot-s1-x-input"), "0.5");
    fireEvent.changeText(view.getByTestId("placement-spot-s1-y-input"), "0.5");
    const overlapping = onChange.mock.calls.some((c) =>
      c[0].some((s) => s.id === "s1" && s.x === 0.5 && s.y === 0.5)
    );
    expect(overlapping).toBe(false);
    expect(view.getByTestId("placement-spot-s1-error")).toBeTruthy();
  });

  it("zooms in and out within bounds", () => {
    const {onZoomChange, view} = setup();
    fireEvent.press(view.getByTestId("placement-zoom-in"));
    expect(onZoomChange).toHaveBeenLastCalledWith(1.25);
    fireEvent.press(view.getByTestId("placement-zoom-out"));
    expect(onZoomChange).toHaveBeenLastCalledWith(0.75);
  });

  it("disables zoom-out at the minimum zoom", () => {
    const {onZoomChange, view} = setup({zoom: 0.5});
    fireEvent.press(view.getByTestId("placement-zoom-out"));
    expect(onZoomChange).not.toHaveBeenCalled();
  });

  it("is read-only when locked: no keyboard moves and no numeric inputs", () => {
    const {onChange, view} = setup({locked: true});
    fireEvent(view.getByTestId("placement-spot-s1"), "keyDown", {
      nativeEvent: {key: "ArrowRight"},
      preventDefault: () => {},
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(view.queryByTestId("placement-spot-s1-x-input")).toBeNull();
  });
});
