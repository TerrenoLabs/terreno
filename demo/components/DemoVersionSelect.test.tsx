import {describe, it} from "bun:test";
import {SelectField} from "@terreno/ui";
import {act, waitFor} from "@testing-library/react-native";
import {assert} from "chai";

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
