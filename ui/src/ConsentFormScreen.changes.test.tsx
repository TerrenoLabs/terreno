import {describe, expect, it} from "bun:test";
import {act, fireEvent, waitFor} from "@testing-library/react-native";

import {ConsentFormScreen} from "./ConsentFormScreen";
import {renderWithTheme} from "./test-utils";
import type {ConsentFormPublic} from "./useConsentForms";

const previousVersion: NonNullable<ConsentFormPublic["previousVersion"]> = {
  agreed: true,
  checkboxes: [],
  content: {en: "Old body text"},
  defaultLocale: "en",
  respondedAt: "2026-06-01T12:00:00.000Z",
  version: 1,
};

const baseForm: ConsentFormPublic = {
  active: true,
  agreeButtonText: "I agree",
  allowDecline: true,
  captureSignature: false,
  checkboxes: [],
  content: {en: "Current body text"},
  declineButtonText: "Decline",
  defaultLocale: "en",
  id: "consent-2",
  order: 0,
  previousVersion,
  required: true,
  requireScrollToBottom: false,
  slug: "consent",
  title: "Consent",
  type: "tos",
  version: 2,
};

const PANEL = "consent-form-changes-panel";

describe("ConsentFormScreen changes panel", () => {
  it("shows the panel when the form has a previousVersion", () => {
    const {getByTestId} = renderWithTheme(
      <ConsentFormScreen form={baseForm} locale="en" onAgree={() => {}} />
    );
    expect(getByTestId(PANEL)).toBeTruthy();
  });

  it("renders the panel below the provisional notice and above the markdown", async () => {
    const form: ConsentFormPublic = {
      ...baseForm,
      provisionalSignature: {signedAt: "2026-10-20T15:30:00.000Z", signedByName: "Dana Rivera"},
    };
    const {getByText, toJSON} = renderWithTheme(
      <ConsentFormScreen form={form} locale="en" onAgree={() => {}} />
    );
    await waitFor(() => expect(getByText("Current body text")).toBeTruthy());
    const tree = JSON.stringify(toJSON());
    const noticeAt = tree.indexOf("consent-form-provisional-notice");
    const panelAt = tree.indexOf(PANEL);
    const bodyAt = tree.lastIndexOf("Current body text");
    expect(noticeAt).toBeGreaterThan(-1);
    expect(panelAt).toBeGreaterThan(noticeAt);
    expect(bodyAt).toBeGreaterThan(panelAt);
  });

  it("hides the panel when showChanges is false", () => {
    const {queryByTestId} = renderWithTheme(
      <ConsentFormScreen form={baseForm} locale="en" onAgree={() => {}} showChanges={false} />
    );
    expect(queryByTestId(PANEL)).toBeNull();
  });

  it("shows the panel when showChanges is true", () => {
    const {getByTestId} = renderWithTheme(
      <ConsentFormScreen form={baseForm} locale="en" onAgree={() => {}} showChanges />
    );
    expect(getByTestId(PANEL)).toBeTruthy();
  });

  it("hides the panel when the form has no previousVersion", () => {
    const {queryByTestId} = renderWithTheme(
      <ConsentFormScreen
        form={{...baseForm, previousVersion: undefined}}
        locale="en"
        onAgree={() => {}}
      />
    );
    expect(queryByTestId(PANEL)).toBeNull();
  });

  it("shows the panel when both texts fall back to the default locale", () => {
    const {getByTestId} = renderWithTheme(
      <ConsentFormScreen
        form={{
          ...baseForm,
          content: {en: "B"},
          previousVersion: {...previousVersion, content: {en: "A"}},
        }}
        locale="en-US"
        onAgree={() => {}}
      />
    );
    expect(getByTestId(PANEL)).toBeTruthy();
  });

  it("hides the panel when the previous text has no entry for the locale shown", () => {
    const {queryByTestId} = renderWithTheme(
      <ConsentFormScreen
        form={{
          ...baseForm,
          content: {en: "B", es: "B-es"},
          previousVersion: {...previousVersion, content: {en: "A"}},
        }}
        locale="es"
        onAgree={() => {}}
      />
    );
    expect(queryByTestId(PANEL)).toBeNull();
  });

  it("applies variables to both texts before diffing", () => {
    const {getByTestId, queryByTestId} = renderWithTheme(
      <ConsentFormScreen
        form={{
          ...baseForm,
          content: {en: "Hello {{name}}"},
          previousVersion: {...previousVersion, content: {en: "Hello Sam"}},
        }}
        locale="en"
        onAgree={() => {}}
        variables={{name: "Sam"}}
      />
    );
    expect(getByTestId(PANEL)).toBeTruthy();
    expect(getByTestId("consent-form-changes-none")).toBeTruthy();
    expect(queryByTestId("consent-form-changes-block-0")).toBeNull();
  });

  it("keeps Agree gated on scrolling to the bottom while the panel is shown", async () => {
    const {getByTestId, queryByTestId, getByText} = renderWithTheme(
      <ConsentFormScreen
        form={{...baseForm, requireScrollToBottom: true}}
        locale="en"
        onAgree={() => {}}
      />
    );
    await waitFor(() => expect(getByText("Current body text")).toBeTruthy());
    expect(getByTestId(PANEL)).toBeTruthy();
    const scroll = getByTestId("consent-form-scroll-view");
    act(() => {
      fireEvent(scroll, "layout", {nativeEvent: {layout: {height: 500}}});
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2000);
    });
    expect(getByTestId("consent-footer-scroll-hint")).toBeTruthy();
    act(() => {
      fireEvent(scroll, "scroll", {
        nativeEvent: {
          contentOffset: {y: 1480},
          contentSize: {height: 2000},
          layoutMeasurement: {height: 500},
        },
      });
    });
    expect(queryByTestId("consent-footer-scroll-hint")).toBeNull();
  });

  it("keeps Agree unlocked when the expanded panel re-measures more than once", async () => {
    const {getByTestId, queryByTestId, getByText} = renderWithTheme(
      <ConsentFormScreen
        form={{...baseForm, requireScrollToBottom: true}}
        locale="en"
        onAgree={() => {}}
      />
    );
    await waitFor(() => expect(getByText("Current body text")).toBeTruthy());
    const scroll = getByTestId("consent-form-scroll-view");
    act(() => {
      fireEvent(scroll, "layout", {nativeEvent: {layout: {height: 500}}});
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2000);
    });
    act(() => {
      fireEvent(scroll, "scroll", {
        nativeEvent: {
          contentOffset: {y: 1480},
          contentSize: {height: 2000},
          layoutMeasurement: {height: 500},
        },
      });
    });
    act(() => {
      fireEvent.press(getByTestId("consent-form-changes-toggle"));
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2000);
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2100);
    });
    expect(queryByTestId("consent-footer-scroll-hint")).toBeNull();
  });

  it("keeps Agree unlocked when the reader expands the changes panel after reaching the bottom", async () => {
    const {getByTestId, queryByTestId, getByText} = renderWithTheme(
      <ConsentFormScreen
        form={{...baseForm, requireScrollToBottom: true}}
        locale="en"
        onAgree={() => {}}
      />
    );
    await waitFor(() => expect(getByText("Current body text")).toBeTruthy());
    const scroll = getByTestId("consent-form-scroll-view");
    act(() => {
      fireEvent(scroll, "layout", {nativeEvent: {layout: {height: 500}}});
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2000);
    });
    act(() => {
      fireEvent.press(getByTestId("consent-form-changes-toggle"));
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 1800);
    });
    act(() => {
      fireEvent(scroll, "scroll", {
        nativeEvent: {
          contentOffset: {y: 1280},
          contentSize: {height: 1800},
          layoutMeasurement: {height: 500},
        },
      });
    });
    expect(queryByTestId("consent-footer-scroll-hint")).toBeNull();
    act(() => {
      fireEvent.press(getByTestId("consent-form-changes-toggle"));
    });
    act(() => {
      fireEvent(scroll, "contentSizeChange", 0, 2000);
    });
    expect(queryByTestId("consent-footer-scroll-hint")).toBeNull();
  });
});
