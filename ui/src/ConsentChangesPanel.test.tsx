import {describe, expect, it} from "bun:test";
import {fireEvent} from "@testing-library/react-native";
import {StyleSheet} from "react-native";

import {ConsentChangesPanel} from "./ConsentChangesPanel";
import {darkThemeConfig, defaultThemePrimitives, lightThemeConfig} from "./Theme";
import {renderWithTheme} from "./test-utils";

interface TextNode {
  children: Array<TextNode | string>;
}

// Collects the visible text under a rendered node so tests don't depend on how children are split.
const textOf = (node: TextNode | string): string => {
  if (typeof node === "string") {
    return node;
  }
  return node.children.map(textOf).join("");
};

const previousVersion = {
  agreed: true,
  checkboxes: [] as Array<{label: string}>,
  content: {en: "unused"},
  defaultLocale: "en",
  respondedAt: "2026-03-03T12:00:00Z",
  version: 2,
};

const previousText = "Keep P1.\n\nRemove this unrelated paragraph.\n\nData kept 30 days.";
const currentText = "Keep P1.\n\nData kept 90 days.\n\nBrand new zebra clause.";

type PanelProps = Parameters<typeof ConsentChangesPanel>[0];

const renderPanel = (overrides: Partial<PanelProps> = {}) =>
  renderWithTheme(
    <ConsentChangesPanel
      currentCheckboxes={[]}
      currentContent={currentText}
      currentVersion={3}
      locale="en-US"
      previousContent={previousText}
      previousVersion={previousVersion}
      {...overrides}
    />
  );

describe("ConsentChangesPanel", () => {
  it("labels added, removed, and changed blocks and shows the word-level change", () => {
    const {getByTestId, getByText} = renderPanel();
    const labels = [0, 1, 2].map((index) =>
      textOf(getByTestId(`consent-form-changes-block-${index}-label`))
    );
    expect(labels.sort()).toEqual(["Added", "Changed", "Removed"]);

    const struck = StyleSheet.flatten(getByText("30").props.style);
    expect(struck?.textDecorationLine).toBe("line-through");
    expect(getByText("90")).toBeTruthy();
  });

  it("strikes through the whole text of a removed block", () => {
    const {getByText} = renderPanel({
      currentContent: "Keep P1.",
      previousContent: "Keep P1.\n\nGone entirely.",
    });
    const struck = StyleSheet.flatten(getByText("Gone entirely.").props.style);
    expect(struck?.textDecorationLine).toBe("line-through");
  });

  it("shows the heading, subline, and unchanged count", () => {
    const {getByTestId} = renderPanel();
    expect(textOf(getByTestId("consent-form-changes-heading"))).toBe(
      "What changed since you last agreed"
    );
    expect(textOf(getByTestId("consent-form-changes-subline"))).toBe(
      "Version 2, agreed Mar 3, 2026 → version 3"
    );
    expect(textOf(getByTestId("consent-form-changes-toggle"))).toBe("Hide changes");
    expect(textOf(getByTestId("consent-form-changes-unchanged"))).toBe("1 section unchanged");
  });

  it("collapses and expands with the toggle", () => {
    const {getByTestId, queryByTestId} = renderPanel();
    fireEvent.press(getByTestId("consent-form-changes-toggle"));
    expect(queryByTestId("consent-form-changes-block-0")).toBeNull();
    expect(textOf(getByTestId("consent-form-changes-heading"))).toBe(
      "This form changed since you last agreed"
    );
    expect(textOf(getByTestId("consent-form-changes-subline")).endsWith("· 3 changes")).toBe(true);
    expect(textOf(getByTestId("consent-form-changes-toggle"))).toBe("Show changes");

    fireEvent.press(getByTestId("consent-form-changes-toggle"));
    expect(getByTestId("consent-form-changes-block-0")).toBeTruthy();
    expect(textOf(getByTestId("consent-form-changes-toggle"))).toBe("Hide changes");
  });

  it("uses singular wording for one change and one unchanged section", () => {
    const {getByTestId} = renderPanel({
      currentContent: "Keep P1.\n\nBrand new zebra clause.",
      previousContent: "Keep P1.",
    });
    expect(textOf(getByTestId("consent-form-changes-unchanged"))).toBe("1 section unchanged");
    fireEvent.press(getByTestId("consent-form-changes-toggle"));
    expect(textOf(getByTestId("consent-form-changes-subline")).endsWith("· 1 change")).toBe(true);
  });

  it("says declined when the previous answer was a decline", () => {
    const {getByTestId} = renderPanel({
      previousVersion: {...previousVersion, agreed: false},
    });
    expect(textOf(getByTestId("consent-form-changes-heading"))).toBe(
      "What changed since you last declined"
    );
    expect(textOf(getByTestId("consent-form-changes-subline"))).toBe(
      "Version 2, declined Mar 3, 2026 → version 3"
    );
  });

  it("shows only a New checkbox block when just a checkbox was added", () => {
    const {getByTestId, queryByTestId} = renderPanel({
      currentCheckboxes: [{label: "I agree to arbitration", required: true}],
      currentContent: "Same text.",
      previousContent: "Same text.",
    });
    expect(textOf(getByTestId("consent-form-changes-block-0-label"))).toBe("New checkbox");
    expect(queryByTestId("consent-form-changes-block-1")).toBeNull();
    expect(queryByTestId("consent-form-changes-none")).toBeNull();
  });

  it("shows a Removed checkbox block when a previous checkbox is gone", () => {
    const {getByTestId, queryByTestId} = renderPanel({
      currentCheckboxes: [],
      currentContent: "Same text.",
      previousContent: "Same text.",
      previousVersion: {...previousVersion, checkboxes: [{label: "Share data with partners"}]},
    });
    expect(textOf(getByTestId("consent-form-changes-block-0-label"))).toBe("Removed checkbox");
    expect(textOf(getByTestId("consent-form-changes-block-0"))).toContain(
      "Share data with partners"
    );
    expect(queryByTestId("consent-form-changes-block-1")).toBeNull();
  });

  it("gives every block an accessibility label naming its change and its text", () => {
    const {getByTestId} = renderPanel({
      currentCheckboxes: [{label: "I agree to arbitration", required: true}],
    });
    const labels = [0, 1, 2, 3].map(
      (index) => getByTestId(`consent-form-changes-block-${index}`).props.accessibilityLabel
    ) as string[];
    labels.forEach((label) => {
      expect(typeof label).toBe("string");
    });

    const added = labels.find((label) => label.startsWith("Added"));
    expect(added).toContain("Brand new zebra clause.");

    const removed = labels.find((label) => label.startsWith("Removed:"));
    expect(removed).toContain("Remove this unrelated paragraph.");

    const changed = labels.find((label) => label.startsWith("Changed"));
    expect(changed).toMatch(/removed 30/);
    expect(changed).toMatch(/added 90/);

    const checkbox = labels.find((label) => label.startsWith("New checkbox"));
    expect(checkbox).toContain("I agree to arbitration");
  });

  it("keeps a literal leading hash so removing it counts as a change", () => {
    const {getByTestId, queryByTestId} = renderPanel({
      currentContent: "123",
      previousContent: "#123",
    });
    expect(queryByTestId("consent-form-changes-none")).toBeNull();
    expect(getByTestId("consent-form-changes-block-0")).toBeTruthy();
  });

  it("says nothing changed and hides the toggle when text and checkboxes match", () => {
    const {getByTestId, queryByTestId} = renderPanel({
      currentContent: "Same text.",
      previousContent: "Same text.",
    });
    expect(textOf(getByTestId("consent-form-changes-none"))).toBe(
      "The text of this form has not changed."
    );
    expect(queryByTestId("consent-form-changes-toggle")).toBeNull();
    expect(queryByTestId("consent-form-changes-block-0")).toBeNull();
  });

  it("hides the unchanged count when every section changed", () => {
    const {queryByTestId} = renderPanel({
      currentContent: "Entirely different zebra words.",
      previousContent: "Original unrelated text here.",
    });
    expect(queryByTestId("consent-form-changes-unchanged")).toBeNull();
  });

  it("strips markdown markers from block text", () => {
    const {getByTestId} = renderPanel({
      currentContent: "Same.\n\n## 7. Arbitration",
      previousContent: "Same.",
    });
    expect(textOf(getByTestId("consent-form-changes-block-0"))).toContain("7. Arbitration");
    expect(textOf(getByTestId("consent-form-changes-block-0"))).not.toContain("#");
  });

  it("strips list markers and emphasis from block text", () => {
    const {getByTestId} = renderPanel({
      currentContent: "Same.\n\n- **Bold** and _soft_ item",
      previousContent: "Same.",
    });
    const text = textOf(getByTestId("consent-form-changes-block-0"));
    expect(text).toContain("Bold and soft item");
    expect(text).not.toContain("**");
    expect(text).not.toContain("_");
    expect(text).not.toContain("- ");
  });

  it("honors a custom testID", () => {
    const {getByTestId} = renderPanel({testID: "custom-panel"});
    expect(getByTestId("custom-panel")).toBeTruthy();
  });

  it("uses the default testID for the root", () => {
    const {getByTestId} = renderPanel();
    expect(getByTestId("consent-form-changes-panel")).toBeTruthy();
  });

  it("keeps changed-word text at AA contrast on the changed-block fill in both themes", () => {
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5]
        .map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
        .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string): number => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high + 0.05) / (low + 0.05);
    };
    const primitive = (key: string): string =>
      (defaultThemePrimitives as unknown as Record<string, string>)[key];

    // The rendered removed and added words use these theme text tokens.
    const {getByText} = renderPanel();
    const removedColor = StyleSheet.flatten(getByText("30").props.style)?.color;
    const addedColor = StyleSheet.flatten(getByText("90").props.style)?.color;
    expect(removedColor).toBe(primitive(lightThemeConfig.text.primary as string));
    expect(addedColor).toBe(primitive(lightThemeConfig.text.primary as string));

    for (const config of [lightThemeConfig, darkThemeConfig]) {
      const fill = primitive(config.surface.warningLight as string);
      const text = primitive(config.text.primary as string);
      expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps block labels at AA contrast on their block surfaces in both themes", () => {
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5]
        .map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
        .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string): number => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high + 0.05) / (low + 0.05);
    };
    const primitive = (key: string): string =>
      (defaultThemePrimitives as unknown as Record<string, string>)[key];

    // The small "New checkbox" and "Removed checkbox" labels sit on the success and error fills.
    const {getByText} = renderPanel({
      currentCheckboxes: [{label: "I agree to arbitration", required: true}],
    });
    const labelColor = StyleSheet.flatten(getByText("New checkbox").props.style)?.color;
    expect(labelColor).toBe(primitive(lightThemeConfig.text.primary as string));

    for (const config of [lightThemeConfig, darkThemeConfig]) {
      const text = primitive(config.text.primary as string);
      for (const surface of ["successLight", "errorLight"] as const) {
        expect(contrast(text, primitive(config.surface[surface] as string))).toBeGreaterThanOrEqual(
          4.5
        );
      }
    }
  });
});
