import {describe, it, spyOn} from "bun:test";
import {SelectField} from "@terreno/ui";
import {act, waitFor} from "@testing-library/react-native";
import {assert} from "chai";
import {Linking, Platform} from "react-native";

import {renderWithTheme} from "../../ui/src/test-utils";
import type {DemoVersionManifest} from "../demoVersions";
import {DemoVersionSelect} from "./DemoVersionSelect";

const manifest: DemoVersionManifest = {
  currentMajor: 57,
  versions: [
    {
      label: "58 preview",
      major: 58,
      preview: true,
      released: false,
      url: "https://v58--terreno-demo.netlify.app",
    },
    {
      label: "57",
      major: 57,
      preview: false,
      released: true,
      url: "https://terreno-demo.netlify.app",
    },
    {
      label: "56",
      major: 56,
      preview: false,
      released: true,
      url: "https://v56--terreno-demo.netlify.app",
    },
  ],
};

const okFetch = async (): Promise<{json: () => Promise<unknown>; ok: boolean}> => ({
  json: async (): Promise<unknown> => manifest,
  ok: true,
});

describe("DemoVersionSelect", () => {
  it("shows the manifest labels and selects this bundle's major", async () => {
    const {getByTestId, UNSAFE_getAllByType} = renderWithTheme(
      <DemoVersionSelect bundleMajor={56} fetchImpl={okFetch} onNavigate={(): void => {}} url="x" />
    );

    await waitFor(() => {
      assert.exists(getByTestId("demo-version-select"));
    });
    const field = UNSAFE_getAllByType(SelectField)[0];
    assert.deepEqual(
      field?.props.options.map((option: {label: string}) => option.label),
      ["58 preview", "57", "56"]
    );
    assert.equal(field?.props.value, "56");
  });

  it("defaults to the current major when this bundle's major is not listed", async () => {
    const {getByTestId, UNSAFE_getAllByType} = renderWithTheme(
      <DemoVersionSelect bundleMajor={99} fetchImpl={okFetch} onNavigate={(): void => {}} url="x" />
    );

    await waitFor(() => {
      assert.exists(getByTestId("demo-version-select"));
    });
    assert.equal(UNSAFE_getAllByType(SelectField)[0]?.props.value, "57");
  });

  it("navigates to the chosen major's deploy, and not to the one already open", async () => {
    const visited: string[] = [];
    const {getByTestId, UNSAFE_getAllByType} = renderWithTheme(
      <DemoVersionSelect
        bundleMajor={57}
        fetchImpl={okFetch}
        onNavigate={(url): void => {
          visited.push(url);
        }}
        url="x"
      />
    );
    await waitFor(() => {
      assert.exists(getByTestId("demo-version-select"));
    });
    const field = UNSAFE_getAllByType(SelectField)[0];

    act(() => {
      field?.props.onChange("57");
      field?.props.onChange("58");
    });

    assert.deepEqual(visited, ["https://v58--terreno-demo.netlify.app"]);
  });

  it("opens the chosen major's deploy through Linking on native by default", async () => {
    const openURL = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    try {
      const {getByTestId, UNSAFE_getAllByType} = renderWithTheme(
        <DemoVersionSelect bundleMajor={57} fetchImpl={okFetch} url="x" />
      );
      await waitFor(() => {
        assert.exists(getByTestId("demo-version-select"));
      });

      act(() => {
        UNSAFE_getAllByType(SelectField)[0]?.props.onChange("56");
      });

      assert.deepEqual(
        openURL.mock.calls.map((call) => call[0]),
        ["https://v56--terreno-demo.netlify.app"]
      );
    } finally {
      openURL.mockRestore();
    }
  });

  it("replaces the current page with the same story on the chosen major's deploy on web", async () => {
    const originalOS = Platform.OS;
    const globals = globalThis as {window?: unknown};
    const originalWindow = globals.window;
    const assigned: string[] = [];
    const openURL = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    try {
      const {getByTestId, UNSAFE_getAllByType} = renderWithTheme(
        <DemoVersionSelect bundleMajor={57} fetchImpl={okFetch} url="x" />
      );
      await waitFor(() => {
        assert.exists(getByTestId("demo-version-select"));
      });
      (Platform as {OS: string}).OS = "web";
      globals.window = {
        location: {
          assign: (url: string): void => {
            assigned.push(url);
          },
          hash: "#props",
          pathname: "/demo/Button",
          search: "?story=primary",
        },
      };

      act(() => {
        UNSAFE_getAllByType(SelectField)[0]?.props.onChange("58");
      });

      assert.deepEqual(assigned, [
        "https://v58--terreno-demo.netlify.app/demo/Button?story=primary#props",
      ]);
      assert.equal(openURL.mock.calls.length, 0, "web does not open a new tab");
    } finally {
      (Platform as {OS: string}).OS = originalOS;
      globals.window = originalWindow;
      openURL.mockRestore();
    }
  });

  it("stays hidden when versions.json cannot be fetched", async () => {
    let calls = 0;
    const {queryByTestId} = renderWithTheme(
      <DemoVersionSelect
        fetchImpl={async () => {
          calls++;
          throw new TypeError("Failed to fetch");
        }}
        url="x"
      />
    );

    await waitFor(() => {
      assert.equal(calls, 1);
    });
    assert.isNull(queryByTestId("demo-version-select"));
  });
});
