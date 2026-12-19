import {describe, expect, it, mock} from "bun:test";
import {fireEvent, within} from "@testing-library/react-native";
import {StyleSheet} from "react-native";

import {renderWithTheme} from "../test-utils";
import {Review, type ReviewFinishInput, type ReviewSpot} from "./Review";

const PAGES = [{height: 792, imageUrl: "blob:page-0", width: 612}];
const SPOTS: ReviewSpot[] = [
  {h: 0.05, id: "s1", label: "Sign here", page: 0, type: "signature", w: 0.2, x: 0.1, y: 0.1},
  {h: 0.05, id: "s2", label: "Title", page: 0, type: "text", w: 0.2, x: 0.5, y: 0.5},
];
const DRAWN_PNG = "data:image/png;base64,iVBORw0KGgo=";

const setup = (overrides: Record<string, unknown> = {}) => {
  const onFinish = mock((_input: ReviewFinishInput) => {});
  const view = renderWithTheme(
    <Review assignments={SPOTS} onFinish={onFinish} pages={PAGES} {...overrides} />
  );
  return {onFinish, ...view};
};

// Types into the first text input inside one spot's container.
const typeInto = (view: ReturnType<typeof setup>, spotId: string, text: string): void => {
  const inputs = within(view.getByTestId(`review-spot-${spotId}`))
    .UNSAFE_getAllByProps({})
    .filter((el) => typeof el.props?.onChangeText === "function");
  expect(inputs.length).toBeGreaterThan(0);
  inputs[0].props.onChangeText(text);
};

const fillAll = (view: ReturnType<typeof setup>): void => {
  typeInto(view, "s1", "Ada Lovelace");
  fireEvent.changeText(view.getByTestId("review-spot-s2-input"), "CEO");
};

describe("Review", () => {
  it("renders the page and only the spots it was given", () => {
    const view = setup();
    expect(view.getByTestId("review-root")).toBeTruthy();
    expect(view.getByTestId("review-spot-s1")).toBeTruthy();
    expect(view.getByTestId("review-spot-s2")).toBeTruthy();
    expect(view.queryByTestId("review-spot-s3")).toBeNull();
  });

  it("blocks Finish signing and names how many spots are unsigned", () => {
    const {onFinish, ...view} = setup();
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
    expect(view.getByTestId("review-unsigned-error")).toBeTruthy();
    expect(within(view.getByTestId("review-unsigned-error")).getByText(/2/)).toBeTruthy();
  });

  it("blocks Finish signing until the disclosure is accepted", () => {
    const {onFinish, ...view} = setup();
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
    expect(view.getByTestId("review-disclosure-error")).toBeTruthy();
  });

  it("finishes with typed and value marks, disclosure and intent", () => {
    const {onFinish, ...view} = setup();
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish.mock.calls[0][0]).toEqual({
      acceptedDisclosure: true,
      fields: [
        {id: "s1", mark: {kind: "typed", text: "Ada Lovelace"}},
        {id: "s2", mark: {kind: "value", text: "CEO"}},
      ],
      intent: true,
    });
  });

  it("sends a drawn signature as a bare base64 png", () => {
    const {onFinish, ...view} = setup({assignments: [SPOTS[0]]});
    fireEvent.press(within(view.getByTestId("review-spot-s1")).getByText("Draw"));
    const pads = within(view.getByTestId("review-spot-s1"))
      .UNSAFE_getAllByProps({})
      .filter((el) => typeof el.props?.onChange === "function" && "fullWidth" in el.props);
    pads[0].props.onChange(DRAWN_PNG);
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish.mock.calls[0][0].fields).toEqual([
      {id: "s1", mark: {kind: "drawn", png: "iVBORw0KGgo="}},
    ]);
  });

  it("previews the exact typed text at its spot", () => {
    const view = setup();
    fillAll(view);
    expect(
      within(view.getByTestId("review-preview-mark-s1")).getByText("Ada Lovelace")
    ).toBeTruthy();
    expect(within(view.getByTestId("review-preview-mark-s2")).getByText("CEO")).toBeTruthy();
  });

  it("clears a mark so the spot can be redrawn and blocks Finish again", () => {
    const {onFinish, ...view} = setup();
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-spot-s1-clear-button"));
    expect(view.queryByTestId("review-preview-mark-s1")).toBeNull();
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
    typeInto({onFinish, ...view}, "s1", "Ada L");
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish.mock.calls[0][0].fields[0]).toEqual({
      id: "s1",
      mark: {kind: "typed", text: "Ada L"},
    });
  });

  it("ignores Finish while a submission is in flight", () => {
    const {onFinish, ...view} = setup({isSubmitting: true});
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
  });

  it("shows a server error without discarding the marks", () => {
    const view = setup({errorText: "Your session expired"});
    fillAll(view);
    expect(view.getByText("Your session expired")).toBeTruthy();
    expect(
      within(view.getByTestId("review-preview-mark-s1")).getByText("Ada Lovelace")
    ).toBeTruthy();
  });
});

// T12 (answer 1a): the guest zooms the review pages with buttons, because Maestro cannot pinch.
// Review owns its zoom; the controls follow Placement's placement-zoom-* pattern.
describe("Review zoom", () => {
  const zoomText = (view: ReturnType<typeof setup>): string => {
    const value = view.getByTestId("review-zoom-value");
    const text = within(value).queryAllByText(/%/);
    return text.length > 0 ? String(text[0].props.children) : String(value.props.children);
  };
  const percent = (text: string): number => Number(text.replace("%", ""));

  it("starts at 100% with labelled zoom buttons", () => {
    const view = setup();
    expect(zoomText(view)).toBe("100%");
    expect(view.getByTestId("review-zoom-in").props.accessibilityLabel).toBeTruthy();
    expect(view.getByTestId("review-zoom-out").props.accessibilityLabel).toBeTruthy();
  });

  it("zooms in above 100% and back out to 100%", () => {
    const view = setup();
    fireEvent.press(view.getByTestId("review-zoom-in"));
    expect(percent(zoomText(view))).toBeGreaterThan(100);
    fireEvent.press(view.getByTestId("review-zoom-out"));
    expect(zoomText(view)).toBe("100%");
  });

  it("stops at a minimum and disables zoom out there", () => {
    const view = setup();
    for (let i = 0; i < 20; i++) {
      fireEvent.press(view.getByTestId("review-zoom-out"));
    }
    const lowest = percent(zoomText(view));
    expect(lowest).toBeGreaterThan(0);
    expect(lowest).toBeLessThan(100);
    expect(view.getByTestId("review-zoom-out").props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(view.getByTestId("review-zoom-out"));
    expect(percent(zoomText(view))).toBe(lowest);
  });

  it("stops at a maximum and disables zoom in there", () => {
    const view = setup();
    for (let i = 0; i < 20; i++) {
      fireEvent.press(view.getByTestId("review-zoom-in"));
    }
    const highest = percent(zoomText(view));
    expect(highest).toBeGreaterThan(100);
    expect(view.getByTestId("review-zoom-in").props.accessibilityState?.disabled).toBe(true);
  });

  it("keeps the marks when the zoom changes", () => {
    const view = setup();
    fillAll(view);
    fireEvent.press(view.getByTestId("review-zoom-in"));
    expect(
      within(view.getByTestId("review-preview-mark-s1")).getByText("Ada Lovelace")
    ).toBeTruthy();
  });
});

// Integration defect: the page frame had no height and every spot sat at the top-left corner,
// because the geometry was passed to Box in a prop it does not read. The signer saw no document.
describe("Review page rendering", () => {
  const styleOf = (view: ReturnType<typeof setup>, testID: string): Record<string, unknown> =>
    StyleSheet.flatten(view.getByTestId(testID).props.style) as Record<string, unknown>;

  it("gives each page frame the page's own shape so the image has a height", () => {
    const view = setup();
    expect(styleOf(view, "review-page-frame-0").aspectRatio).toBeCloseTo(612 / 792, 5);
  });

  it("shows the frozen page image it was given", () => {
    const view = setup();
    const image = view.getByTestId("review-page-image-0");
    expect(image.props.source).toEqual({uri: "blob:page-0"});
    expect(image.props.accessibilityLabel).toBe("Page 1");
  });

  it("puts an empty spot where the sender placed it", () => {
    const view = setup();
    const style = styleOf(view, "review-placeholder-s2");
    expect(style).toMatchObject({height: "5%", left: "50%", top: "50%", width: "20%"});
    expect(style.position).toBe("absolute");
  });

  it("previews a mark at the same place the spot was", () => {
    const view = setup();
    fireEvent.changeText(view.getByTestId("review-spot-s2-input"), "CEO");
    const style = styleOf(view, "review-preview-mark-s2");
    expect(style).toMatchObject({height: "5%", left: "50%", top: "50%", width: "20%"});
  });

  it("keeps spot positions relative to the page when zoomed", () => {
    const view = setup();
    fireEvent(view.getByTestId("review-pages"), "layout", {
      nativeEvent: {layout: {height: 600, width: 400, x: 0, y: 0}},
    });
    // Box adds its border to a numeric width, so compare the growth, not exact pixels.
    const fitted = Number(styleOf(view, "review-page-0").width);
    expect(fitted).toBeGreaterThanOrEqual(400);
    expect(fitted).toBeLessThan(410);
    fireEvent.press(view.getByTestId("review-zoom-in"));
    expect(Number(styleOf(view, "review-page-0").width) - fitted).toBe(100);
    expect(styleOf(view, "review-page-frame-0").aspectRatio).toBeCloseTo(612 / 792, 5);
    expect(styleOf(view, "review-placeholder-s2")).toMatchObject({left: "50%", top: "50%"});
  });

  it("blocks Finish signing while a page failed to display, and offers a retry", () => {
    const onReloadPages = mock(() => {});
    const {onFinish, ...view} = setup({onReloadPages});
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    fireEvent(view.getByTestId("review-page-image-0"), "error", {nativeEvent: {error: "x"}});
    expect(view.getByTestId("review-page-error-0")).toBeTruthy();
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
    expect(view.getByTestId("review-pages-error")).toBeTruthy();

    fireEvent.press(view.getByTestId("review-page-retry-0"));
    expect(onReloadPages).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId("review-page-error-0")).toBeNull();
    fireEvent(view.getByTestId("review-page-image-0"), "load");
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("blocks Finish signing when a page has no image to show", () => {
    const {onFinish, ...view} = setup({
      pages: [{height: 792, width: 612}],
      requirePageImages: true,
    });
    fillAll({onFinish, ...view});
    fireEvent.press(view.getByTestId("review-disclosure-checkbox"));
    expect(view.getByTestId("review-page-error-0")).toBeTruthy();
    fireEvent.press(view.getByTestId("review-finish-button"));
    expect(onFinish).not.toHaveBeenCalled();
  });
});
