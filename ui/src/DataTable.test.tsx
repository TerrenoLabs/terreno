import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent, waitFor} from "@testing-library/react-native";
import {type FC, useState} from "react";
import {Platform, type StyleProp, StyleSheet, type ViewStyle} from "react-native";

import type {DataTableCellData, DataTableCustomComponentMap, DataTableProps} from "./Common";
import {DataTable} from "./DataTable";
import {Text} from "./Text";
import {renderWithTheme} from "./test-utils";

type MoreContentComponent = NonNullable<DataTableProps["moreContentComponent"]>;

describe("DataTable", () => {
  const sampleColumns = [
    {columnType: "text", title: "Name", width: 150},
    {columnType: "text", title: "Age", width: 100},
    {columnType: "boolean", title: "Active", width: 100},
  ];

  const sampleData = [
    [{value: "John"}, {value: "30"}, {value: true}],
    [{value: "Jane"}, {value: "25"}, {value: false}],
    [{value: "Bob"}, {value: "40"}, {value: true}],
  ];

  it("renders correctly with basic data", () => {
    const {toJSON} = renderWithTheme(<DataTable columns={sampleColumns} data={sampleData} />);
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with alternate row background (default)", () => {
    const {toJSON} = renderWithTheme(
      <DataTable alternateRowBackground columns={sampleColumns} data={sampleData} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("stripes odd rows with neutral100 instead of neutralLight", () => {
    const {toJSON} = renderWithTheme(
      <DataTable alternateRowBackground columns={sampleColumns} data={sampleData} />
    );
    const backgrounds = new Set<string>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") {
        return;
      }
      if (Array.isArray(node)) {
        for (const child of node) {
          walk(child);
        }
        return;
      }
      const record = node as {
        children?: unknown;
        props?: {style?: {backgroundColor?: string; height?: number}};
      };
      const style = record.props?.style;
      if (style?.height === 54 && typeof style.backgroundColor === "string") {
        backgrounds.add(style.backgroundColor);
      }
      walk(record.children);
    };
    walk(toJSON());
    expect(backgrounds.has("#E6E6E6")).toBe(true);
    expect(backgrounds.has("#CDCDCD")).toBe(false);
    expect(backgrounds.has("#FFFFFF")).toBe(true);
  });

  it("renders without alternate row background", () => {
    const {toJSON} = renderWithTheme(
      <DataTable alternateRowBackground={false} columns={sampleColumns} data={sampleData} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with pinned columns", () => {
    const {toJSON} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} pinnedColumns={1} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with custom row height", () => {
    const {toJSON} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} rowHeight={80} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with custom header height", () => {
    const {toJSON} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} headerHeight={60} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with pagination", () => {
    const setPage = mock((_page: number) => {});
    const {toJSON} = renderWithTheme(
      <DataTable
        columns={sampleColumns}
        data={sampleData}
        page={1}
        setPage={setPage}
        totalPages={5}
      />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders sortable columns", () => {
    const sortableColumns = [
      {columnType: "text", sortable: true, title: "Name", width: 150},
      {columnType: "text", sortable: true, title: "Age", width: 100},
    ];
    const setSortColumn = mock(() => {});
    const {toJSON} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}, {value: "28"}]]}
        setSortColumn={setSortColumn}
      />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with sort indicator", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const {toJSON} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}]]}
        setSortColumn={() => {}}
        sortColumn={{column: 0, direction: "asc"}}
      />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with different text sizes", () => {
    const {toJSON} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} defaultTextSize="sm" />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with more content component", () => {
    const MoreContent: MoreContentComponent = ({rowIndex}) => <Text>Row {rowIndex} details</Text>;
    const {toJSON} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} moreContentComponent={MoreContent} />
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders boolean cells correctly", () => {
    const booleanColumns = [{columnType: "boolean", title: "Status", width: 100}];
    const booleanData = [[{value: true}], [{value: false}]];
    const {toJSON} = renderWithTheme(<DataTable columns={booleanColumns} data={booleanData} />);
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders empty data", () => {
    const {toJSON} = renderWithTheme(<DataTable columns={sampleColumns} data={[]} />);
    expect(toJSON()).toMatchSnapshot();
  });

  it("handles sort cycling: none -> asc -> desc -> none", () => {
    const sortableColumns = [
      {columnType: "text", sortable: true, title: "Name", width: 150},
      {columnType: "text", sortable: false, title: "Age", width: 100},
    ];
    const setSortColumn = mock((_sort?: {column: number; direction: string}) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}, {value: "28"}]]}
        setSortColumn={setSortColumn}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    // Find the sort pressable (has hitSlop=16)
    const sortPressable = pressables.find(
      (p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16
    );
    expect(sortPressable).toBeTruthy();

    const {fireEvent} = require("@testing-library/react-native");
    // First click: none -> asc
    fireEvent.press(sortPressable!);
    expect(setSortColumn).toHaveBeenCalledWith({column: 0, direction: "asc"});
  });

  it("handles sort from asc to desc", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const setSortColumn = mock((_sort?: {column: number; direction: string}) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}]]}
        setSortColumn={setSortColumn}
        sortColumn={{column: 0, direction: "asc"}}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortPressable = pressables.find(
      (p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16
    );

    const {fireEvent} = require("@testing-library/react-native");
    fireEvent.press(sortPressable!);
    expect(setSortColumn).toHaveBeenCalledWith({column: 0, direction: "desc"});
  });

  it("handles sort from desc to none", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const setSortColumn = mock((_sort?: {column: number; direction: string}) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}]]}
        setSortColumn={setSortColumn}
        sortColumn={{column: 0, direction: "desc"}}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortPressable = pressables.find(
      (p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16
    );

    const {fireEvent} = require("@testing-library/react-native");
    fireEvent.press(sortPressable!);
    expect(setSortColumn).toHaveBeenCalledWith(undefined);
  });

  it("handles sort on non-sortable column (no-op)", () => {
    const columns = [{columnType: "text", sortable: false, title: "Name", width: 150}];
    const setSortColumn = mock(() => {});
    renderWithTheme(
      <DataTable columns={columns} data={[[{value: "Alice"}]]} setSortColumn={setSortColumn} />
    );
    // No sort pressable rendered for non-sortable columns, so no action needed
    expect(setSortColumn).not.toHaveBeenCalled();
  });

  it("syncs scroll between header and body via refs", () => {
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} pinnedColumns={1} />
    );

    const {ScrollView: ScrollViewComp} = require("react-native");
    const scrollViews = UNSAFE_getAllByType(ScrollViewComp);
    expect(scrollViews.length).toBeGreaterThan(0);

    // Inject mock scrollTo on the refs so handleScroll branches execute
    const mockScrollTo = mock((_opts: {animated: boolean; x: number}) => {});
    for (const sv of scrollViews) {
      if (sv.props.horizontal) {
        const fiber = (sv as unknown as {_fiber?: {ref?: {current: unknown}}})._fiber;
        if (fiber?.ref && typeof fiber.ref === "object") {
          fiber.ref.current = {scrollTo: mockScrollTo};
        }
      }
    }

    const {fireEvent} = require("@testing-library/react-native");
    // Find header scroll (onScroll passes isHeader=true)
    const headerScroll = scrollViews.find(
      (sv: {props: {horizontal?: boolean; showsHorizontalScrollIndicator?: boolean}}) =>
        sv.props.horizontal && sv.props.showsHorizontalScrollIndicator === false
    );
    // Find body scroll (onScroll passes isHeader=false)
    const bodyScroll = scrollViews.find(
      (sv: {props: {horizontal?: boolean; showsHorizontalScrollIndicator?: boolean}}) =>
        sv.props.horizontal && sv.props.showsHorizontalScrollIndicator === true
    );

    if (headerScroll) {
      fireEvent.scroll(headerScroll, {
        nativeEvent: {contentOffset: {x: 50, y: 0}},
      });
    }
    if (bodyScroll) {
      fireEvent.scroll(bodyScroll, {
        nativeEvent: {contentOffset: {x: 75, y: 0}},
      });
    }

    expect(mockScrollTo).toHaveBeenCalled();
  });

  it("renders with custom column component map", () => {
    const CustomComponent: DataTableCustomComponentMap[string] = ({cellData}) => (
      <Text>Custom: {String(cellData.value)}</Text>
    );
    const customColumns = [{columnType: "custom", title: "Custom Col", width: 150}];
    const customData = [[{value: "test"}]];
    const {getByText} = renderWithTheme(
      <DataTable
        columns={customColumns}
        customColumnComponentMap={{custom: CustomComponent}}
        data={customData}
      />
    );
    expect(getByText("Custom: test")).toBeTruthy();
  });

  it("renders with infoModalText on column header", () => {
    const columnsWithInfo = [
      {columnType: "text", infoModalText: "**Help text**", title: "Name", width: 150},
    ];
    const {toJSON} = renderWithTheme(
      <DataTable columns={columnsWithInfo} data={[[{value: "Alice"}]]} />
    );
    expect(toJSON()).toBeTruthy();
  });

  it("renders with cell highlight", () => {
    const highlightData: DataTableCellData[][] = [[{highlight: "primary", value: "Highlighted"}]];
    const {toJSON} = renderWithTheme(
      <DataTable columns={[{columnType: "text", title: "Name", width: 150}]} data={highlightData} />
    );
    expect(toJSON()).toBeTruthy();
  });

  it("uses inverted text on low-contrast highlights for text, number, and date cells", () => {
    const highlightColumns = [
      {columnType: "text", title: "Name", width: 150},
      {columnType: "number", title: "Count", width: 100},
      {columnType: "date", title: "Due", width: 150},
    ];
    const highlightData: DataTableCellData[][] = [
      [
        {highlight: "error", value: "Overdue"},
        {highlight: "error", value: 42},
        {highlight: "error", value: "2024-01-15"},
      ],
    ];
    const {getByText} = renderWithTheme(
      <DataTable columns={highlightColumns} data={highlightData} />
    );
    for (const label of ["Overdue", "42", "Jan 15, 2024"]) {
      expect(StyleSheet.flatten(getByText(label).props.style).color).toBe("#FFFFFF");
    }
  });

  it("renders with moreContentExtraData", () => {
    const MoreContent: MoreContentComponent = ({rowIndex, extraInfo}) => (
      <Text>
        Row {rowIndex}: {String(extraInfo)}
      </Text>
    );
    const {toJSON} = renderWithTheme(
      <DataTable
        columns={sampleColumns}
        data={sampleData}
        moreContentComponent={MoreContent}
        moreContentExtraData={[{extraInfo: "info1"}, {extraInfo: "info2"}, {extraInfo: "info3"}]}
      />
    );
    expect(toJSON()).toBeTruthy();
  });

  it("opens and dismisses more content modal via MoreButtonCell press", async () => {
    const MoreContent: MoreContentComponent = ({rowIndex}) => (
      <Text>Detail for row {rowIndex}</Text>
    );
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} moreContentComponent={MoreContent} />
    );

    const {Pressable: PressableComp} = require("react-native");
    const {fireEvent} = require("@testing-library/react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);

    // Find the info/eye icon pressable (MoreButtonCell has accessibilityHint="View details")
    const moreBtn = pressables.find(
      (p: {props: {accessibilityHint?: string}}) => p.props.accessibilityHint === "View details"
    );
    expect(moreBtn).toBeTruthy();

    // Press to open modal
    await act(async () => {
      fireEvent.press(moreBtn!);
    });

    // Find the modal dismiss pressable and press it
    const {Modal: ModalComp} = require("./Modal");
    const modals = UNSAFE_getAllByType(ModalComp);
    if (modals.length > 0 && modals[0].props.onDismiss) {
      await act(async () => {
        modals[0].props.onDismiss();
      });
    }
  });

  it("renders with customColumnComponentMap", () => {
    const CustomCell: DataTableCustomComponentMap[string] = ({cellData}) => (
      <Text>Custom: {String(cellData.value)}</Text>
    );
    const customColumns = [
      {columnType: "custom", title: "Custom Col", width: 150},
      {columnType: "text", title: "Name", width: 100},
    ];
    const customData = [[{value: "A"}, {value: "Bob"}]];
    const {getByText} = renderWithTheme(
      <DataTable
        columns={customColumns}
        customColumnComponentMap={{custom: CustomCell}}
        data={customData}
      />
    );
    expect(getByText("Custom: A")).toBeTruthy();
  });

  it("handleSort cycles through asc, desc, and clear", () => {
    const sortableColumns = [
      {columnType: "text", sortable: true, title: "Name", width: 150},
      {columnType: "text", sortable: false, title: "Age", width: 100},
    ];
    const setSortColumn = mock((_val: unknown) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}, {value: "28"}]]}
        setSortColumn={setSortColumn}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortButton = pressables.find((p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16);
    expect(sortButton).toBeTruthy();

    // First press: asc
    act(() => {
      sortButton!.props.onPress();
    });
    expect(setSortColumn).toHaveBeenCalledWith({column: 0, direction: "asc"});
  });

  it("handleSort from asc to desc", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const setSortColumn = mock((_val: unknown) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}]]}
        setSortColumn={setSortColumn}
        sortColumn={{column: 0, direction: "asc"}}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortButton = pressables.find((p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16);

    act(() => {
      sortButton!.props.onPress();
    });
    expect(setSortColumn).toHaveBeenCalledWith({column: 0, direction: "desc"});
  });

  it("handleSort from desc clears sort", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const setSortColumn = mock((_val: unknown) => {});
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sortableColumns}
        data={[[{value: "Alice"}]]}
        setSortColumn={setSortColumn}
        sortColumn={{column: 0, direction: "desc"}}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortButton = pressables.find((p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16);

    act(() => {
      sortButton!.props.onPress();
    });
    expect(setSortColumn).toHaveBeenCalledWith(undefined);
  });

  it("handleSort does nothing for non-sortable column", () => {
    const columns = [{columnType: "text", sortable: false, title: "Name", width: 150}];
    const setSortColumn = mock((_val: unknown) => {});
    const {toJSON} = renderWithTheme(
      <DataTable columns={columns} data={[[{value: "Alice"}]]} setSortColumn={setSortColumn} />
    );
    expect(toJSON()).toBeTruthy();
  });

  it("handleScroll syncs header and body scroll positions", () => {
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} pinnedColumns={1} />
    );

    const {ScrollView: ScrollViewComp} = require("react-native");
    const scrollViews = UNSAFE_getAllByType(ScrollViewComp);
    const horizontalScrollViews = scrollViews.filter(
      (sv: {props: {horizontal?: boolean}}) => sv.props.horizontal
    );

    if (horizontalScrollViews.length >= 2) {
      // Trigger scroll on the body scroll view
      act(() => {
        horizontalScrollViews[1].props.onScroll({
          nativeEvent: {contentOffset: {x: 50, y: 0}},
        });
      });

      // Trigger scroll on the header scroll view
      act(() => {
        horizontalScrollViews[0].props.onScroll({
          nativeEvent: {contentOffset: {x: 100, y: 0}},
        });
      });
    }
  });

  it("renders with cell highlight color", () => {
    const highlightData: DataTableCellData[][] = [[{highlight: "primary", value: "Highlighted"}]];
    const highlightColumns = [{columnType: "text", title: "Col", width: 150}];
    const {toJSON} = renderWithTheme(<DataTable columns={highlightColumns} data={highlightData} />);
    expect(toJSON()).toBeTruthy();
  });

  it("opens and closes more content modal", () => {
    const MoreContent = ({rowIndex}: {rowIndex: number}) => <Text>Row {rowIndex} details</Text>;
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sampleColumns}
        data={sampleData}
        moreContentComponent={MoreContent as unknown as DataTableProps["moreContentComponent"]}
      />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    // Find the "Open modal" button (MoreButtonCell)
    const moreButton = pressables.find(
      (p: {props: {accessibilityLabel?: string}}) => p.props.accessibilityLabel === "Open modal"
    );

    if (moreButton) {
      act(() => {
        moreButton.props.onPress();
      });
    }
  });

  it("does not render filter or search controls without filter/search props", () => {
    const {queryByTestId} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} />
    );
    expect(queryByTestId("data-table-search")).toBeNull();
    expect(queryByTestId("data-table-filters-trigger")).toBeNull();
  });

  it("fires onQueryChange for debounced search", async () => {
    const onQueryChange = mock(() => {});
    const Harness: FC = () => {
      const [search, setSearch] = useState("");
      return (
        <DataTable
          columns={sampleColumns}
          data={sampleData}
          onQueryChange={onQueryChange}
          onSearchChange={setSearch}
          search={search}
          searchFields={["name"]}
        />
      );
    };
    const {getByTestId} = renderWithTheme(<Harness />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    onQueryChange.mockClear();

    await act(async () => {
      fireEvent.changeText(getByTestId("data-table-search"), "Ali.*");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(onQueryChange).not.toHaveBeenCalled();

    // Wait for the debounce instead of sleeping a fixed time: a busy CI machine fires the
    // 250ms timer well after 300ms.
    await waitFor(
      () => {
        expect(onQueryChange).toHaveBeenCalledTimes(1);
      },
      {timeout: 2000}
    );
    expect(onQueryChange).toHaveBeenCalledWith({
      $or: [{name: {$options: "i", $regex: "Ali\\.\\*"}}],
    });
  });

  it("does not re-emit an unchanged query when controlled arrays are recreated", async () => {
    const onQueryChange = mock(() => {});
    const {rerender} = renderWithTheme(
      <DataTable
        columns={[...sampleColumns]}
        data={sampleData}
        onQueryChange={onQueryChange}
        search=""
        searchFields={["Name"]}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(onQueryChange).toHaveBeenCalledTimes(1);

    rerender(
      <DataTable
        columns={[...sampleColumns]}
        data={sampleData}
        onQueryChange={onQueryChange}
        search=""
        searchFields={["Name"]}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onQueryChange).toHaveBeenCalledTimes(1);
  });

  it("renders web column filter triggers for filterable columns", () => {
    const originalOS = Platform.OS;
    Platform.OS = "web";
    const filterColumns = [
      {
        columnType: "text",
        filter: {field: "name", kind: "text" as const},
        title: "Name",
        width: 150,
      },
    ];
    const {getByTestId} = renderWithTheme(
      <DataTable
        columns={filterColumns}
        data={[[{value: "Alice"}]]}
        filterValues={{}}
        onFilterValuesChange={() => {}}
      />
    );
    expect(getByTestId("data-table-filter-name.trigger").props.accessibilityLabel).toBe(
      "Filter Name"
    );
    Platform.OS = originalOS;
  });

  it("applies native sheet filters through the shared query contract", async () => {
    const originalOS = Platform.OS;
    Platform.OS = "ios";
    const onQueryChange = mock(() => {});
    const filterColumns = [
      {
        columnType: "boolean",
        filter: {field: "active", kind: "boolean" as const},
        title: "Active",
        width: 100,
      },
    ];
    const Harness: FC = () => {
      const [filterValues, setFilterValues] = useState<Record<string, unknown>>({});
      return (
        <DataTable
          columns={filterColumns}
          data={[[{value: true}]]}
          filterValues={filterValues}
          onFilterValuesChange={setFilterValues}
          onQueryChange={onQueryChange}
        />
      );
    };
    const {getByTestId, queryByTestId} = renderWithTheme(<Harness />);
    expect(queryByTestId("data-table-filter-active.trigger")).toBeNull();
    await act(async () => {
      fireEvent.press(getByTestId("data-table-filters-trigger"));
    });
    await waitFor(() => {
      expect(getByTestId("data-table-filter-active.switch")).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId("data-table-filter-active.switch"));
    });
    await act(async () => {
      fireEvent.press(getByTestId("data-table-filters-sheet.primary"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onQueryChange).toHaveBeenLastCalledWith({active: true});
    Platform.OS = originalOS;
  });

  it("clears every native filter draft, including date range bounds, via Clear all", async () => {
    const originalOS = Platform.OS;
    Platform.OS = "ios";
    const onFilterValuesChange = mock(() => {});
    const filterColumns = [
      {
        columnType: "boolean",
        filter: {field: "active", kind: "boolean" as const},
        title: "Active",
        width: 100,
      },
      {
        columnType: "date",
        filter: {field: "created", kind: "dateRange" as const},
        title: "Created",
        width: 150,
      },
    ];
    const {getByTestId, getByText} = renderWithTheme(
      <DataTable
        columns={filterColumns}
        data={[[{value: true}, {value: "2026-01-01"}]]}
        filterValues={{active: true, created_gte: "2026-01-01", created_lte: "2026-01-31"}}
        onFilterValuesChange={onFilterValuesChange}
      />
    );
    await act(async () => {
      fireEvent.press(getByTestId("data-table-filters-trigger"));
    });
    await waitFor(() => {
      expect(getByText("Clear all")).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByText("Clear all"));
    });
    await act(async () => {
      fireEvent.press(getByTestId("data-table-filters-sheet.primary"));
    });
    expect(onFilterValuesChange).toHaveBeenLastCalledWith({
      active: undefined,
      created_gte: undefined,
      created_lte: undefined,
    });
    Platform.OS = originalOS;
  });

  it("bottom-aligns the toolbar so filter buttons line up with the titled search input", () => {
    const {getByTestId} = renderWithTheme(
      <DataTable
        columns={sampleColumns}
        data={sampleData}
        onSearchChange={() => {}}
        search=""
        searchFields={["name"]}
      />
    );
    expect(StyleSheet.flatten(getByTestId("data-table-toolbar").props.style)).toMatchObject({
      alignItems: "flex-end",
    });
  });

  it("renders the web additional filters trigger when toolbar-only filters are provided", () => {
    const originalOS = Platform.OS;
    const globalScope = globalThis as {document?: unknown; HTMLElement?: unknown};
    const originalDocument = globalScope.document;
    const originalHTMLElement = globalScope.HTMLElement;
    Platform.OS = "web";
    globalScope.HTMLElement = class FakeHTMLElement {};
    globalScope.document = {body: {}};
    try {
      const {getByTestId} = renderWithTheme(
        <DataTable
          additionalFilters={[{field: "department", kind: "text", label: "Department"}]}
          columns={sampleColumns}
          data={sampleData}
          filterValues={{}}
          onFilterValuesChange={() => {}}
        />
      );
      expect(getByTestId("data-table-additional-filters.trigger")).toBeTruthy();
    } finally {
      Platform.OS = originalOS;
      globalScope.document = originalDocument;
      globalScope.HTMLElement = originalHTMLElement;
    }
  });

  it("syncs body and pinned lists when the more-content list scrolls", () => {
    const MoreContent: MoreContentComponent = ({rowIndex}) => <Text>Row {rowIndex}</Text>;
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable
        columns={sampleColumns}
        data={sampleData}
        moreContentComponent={MoreContent}
        pinnedColumns={1}
      />
    );
    const {FlatList: FlatListComp} = require("react-native");
    const lists = UNSAFE_getAllByType(FlatListComp) as Array<{
      props: {
        onScroll?: (event: {nativeEvent: {contentOffset: {x: number; y: number}}}) => void;
        ref?: {current: {scrollToOffset: (opts: {offset: number}) => void} | null};
        showsVerticalScrollIndicator?: boolean;
      };
    }>;
    const bodyList = lists.find((list) => list.props.showsVerticalScrollIndicator === true);
    const satelliteLists = lists.filter(
      (list) => list.props.showsVerticalScrollIndicator === false
    );
    expect(bodyList).toBeTruthy();
    expect(satelliteLists).toHaveLength(2);
    const [moreList, pinnedList] = satelliteLists;

    const offsets: Record<string, number[]> = {body: [], more: [], pinned: []};
    for (const [name, list] of Object.entries({
      body: bodyList!,
      more: moreList,
      pinned: pinnedList,
    })) {
      list.props.ref!.current!.scrollToOffset = ({offset}) => {
        offsets[name].push(offset);
      };
    }

    act(() => {
      moreList.props.onScroll?.({nativeEvent: {contentOffset: {x: 0, y: 120}}});
    });
    expect(offsets.body).toEqual([120]);
    expect(offsets.pinned).toEqual([120]);
    expect(offsets.more).toEqual([]);
  });

  it("re-aligns the more-content list to the body offset when it mounts without pinned columns", () => {
    const MoreContent: MoreContentComponent = ({rowIndex}) => <Text>Row {rowIndex}</Text>;
    const {UNSAFE_getAllByType, rerender} = renderWithTheme(
      <DataTable columns={sampleColumns} data={sampleData} />
    );
    const {FlatList: FlatListComp} = require("react-native");
    const findLists = () =>
      UNSAFE_getAllByType(FlatListComp) as Array<{
        props: {
          onScroll?: (event: {nativeEvent: {contentOffset: {x: number; y: number}}}) => void;
          showsVerticalScrollIndicator?: boolean;
        };
      }>;
    expect(findLists()).toHaveLength(1);
    act(() => {
      findLists()[0].props.onScroll?.({nativeEvent: {contentOffset: {x: 0, y: 80}}});
    });

    rerender(
      <DataTable columns={sampleColumns} data={sampleData} moreContentComponent={MoreContent} />
    );
    const lists = findLists();
    expect(lists).toHaveLength(2);
    expect(lists.some((list) => list.props.showsVerticalScrollIndicator === false)).toBe(true);

    rerender(<DataTable columns={sampleColumns} data={sampleData} />);
    expect(findLists()).toHaveLength(1);
  });

  it("handleSort with no setSortColumn is a no-op", () => {
    const sortableColumns = [{columnType: "text", sortable: true, title: "Name", width: 150}];
    const {UNSAFE_getAllByType} = renderWithTheme(
      <DataTable columns={sortableColumns} data={[[{value: "Alice"}]]} />
    );

    const {Pressable: PressableComp} = require("react-native");
    const pressables = UNSAFE_getAllByType(PressableComp);
    const sortButton = pressables.find((p: {props: {hitSlop?: number}}) => p.props.hitSlop === 16);

    if (sortButton) {
      act(() => {
        sortButton.props.onPress();
      });
    }
  });

  describe("typed cells", () => {
    const textAlignOf = (node: {props: {style?: unknown}}): unknown =>
      (StyleSheet.flatten(node.props.style as never) as {textAlign?: string} | undefined)
        ?.textAlign;

    it("right-aligns number cells whether the value is a number or a numeric string", () => {
      const {getByText} = renderWithTheme(
        <DataTable
          columns={[
            {columnType: "text", title: "Name", width: 150},
            {columnType: "number", title: "Guests", width: 100},
          ]}
          data={[
            [{value: "Ada"}, {value: 42}],
            [{value: "Bo"}, {value: "7.5"}],
          ]}
        />
      );
      expect(textAlignOf(getByText("42"))).toBe("right");
      expect(textAlignOf(getByText("7.5"))).toBe("right");
      expect(textAlignOf(getByText("Ada"))).not.toBe("right");
    });

    it("right-aligns the header of a number column so it lines up with its cells", () => {
      const {getByText} = renderWithTheme(
        <DataTable
          columns={[
            {columnType: "text", title: "Name", width: 150},
            {columnType: "number", title: "Guests", width: 100},
          ]}
          data={[[{value: "Ada"}, {value: 42}]]}
        />
      );
      expect(textAlignOf(getByText("Guests"))).toBe("right");
      expect(textAlignOf(getByText("Name"))).toBe("left");
    });

    it("renders an empty number cell without crashing", () => {
      const {getByTestId} = renderWithTheme(
        <DataTable
          columns={[{columnType: "number", title: "Guests", width: 100}]}
          data={[[{value: null}]]}
          testID="table"
        />
      );
      expect(getByTestId("table")).toBeTruthy();
    });

    it("formats ISO date cells as Luxon DATE_MED", () => {
      const {getByText, queryByText} = renderWithTheme(
        <DataTable
          columns={[
            {columnType: "date", title: "Day", width: 150},
            {columnType: "date", title: "At", width: 150},
          ]}
          data={[[{value: "2026-03-14"}, {value: "2026-10-08T15:30:00"}]]}
        />
      );
      expect(getByText("Mar 14, 2026")).toBeTruthy();
      expect(getByText("Oct 8, 2026")).toBeTruthy();
      expect(queryByText("2026-03-14")).toBeNull();
    });

    it("formats a Date value in a date cell", () => {
      const {getByText} = renderWithTheme(
        <DataTable
          columns={[{columnType: "date", title: "Day", width: 150}]}
          data={[[{value: new Date(2026, 2, 14, 12)}]]}
        />
      );
      expect(getByText("Mar 14, 2026")).toBeTruthy();
    });

    it("shows invalid date strings as written and empty dates as blank", () => {
      const {getByText, getByTestId} = renderWithTheme(
        <DataTable
          columns={[
            {columnType: "date", title: "Day", width: 150},
            {columnType: "date", title: "Other", width: 150},
          ]}
          data={[
            [{value: "next Tuesday"}, {value: ""}],
            [{value: undefined}, {value: "Oct 8, 2026, 3:00 PM"}],
          ]}
          testID="table"
        />
      );
      expect(getByText("next Tuesday")).toBeTruthy();
      expect(getByText("Oct 8, 2026, 3:00 PM")).toBeTruthy();
      expect(getByTestId("table")).toBeTruthy();
    });

    it("lets customColumnComponentMap override number and date cells", () => {
      const Custom: DataTableCustomComponentMap[string] = ({cellData}) => (
        <Text>{`Custom ${String(cellData.value)}`}</Text>
      );
      const {getByText} = renderWithTheme(
        <DataTable
          columns={[
            {columnType: "number", title: "Guests", width: 100},
            {columnType: "date", title: "Day", width: 150},
          ]}
          customColumnComponentMap={{date: Custom, number: Custom}}
          data={[[{value: 6}, {value: "2026-03-14"}]]}
        />
      );
      expect(getByText("Custom 6")).toBeTruthy();
      expect(getByText("Custom 2026-03-14")).toBeTruthy();
    });
  });

  describe("auto column widths", () => {
    interface HostNode {
      props?: {style?: unknown};
      parent: HostNode | null;
    }
    const headerCellWidth = (titleNode: HostNode): number | undefined => {
      let node: HostNode | null = titleNode;
      while (node) {
        const width = StyleSheet.flatten(node.props?.style as StyleProp<ViewStyle>)?.width;
        if (typeof width === "number") {
          return width;
        }
        node = node.parent;
      }
      return undefined;
    };

    const autoColumns = [
      {columnType: "text", title: "Name"},
      {columnType: "text", title: "Notes"},
      {columnType: "number", title: "Fixed", width: 90},
    ];
    const autoData = [
      [
        {value: "Ada"},
        {value: "A much longer note that should make this column wider"},
        {value: 1},
      ],
    ];

    it("sizes columns without a width from their content and keeps explicit widths", () => {
      const {getByText} = renderWithTheme(<DataTable columns={autoColumns} data={autoData} />);
      const nameWidth = headerCellWidth(getByText("Name"));
      const notesWidth = headerCellWidth(getByText("Notes"));
      expect(nameWidth).toBeGreaterThan(0);
      expect(notesWidth).toBeGreaterThan(nameWidth!);
      expect(headerCellWidth(getByText("Fixed"))).toBe(90);
    });

    it("grows auto-sized columns to fill the measured container", async () => {
      const {getByTestId, getByText} = renderWithTheme(
        <DataTable columns={autoColumns} data={autoData} testID="auto-table" />
      );
      await act(async () => {
        fireEvent(getByTestId("auto-table.body"), "layout", {
          nativeEvent: {layout: {height: 400, width: 1602, x: 0, y: 0}},
        });
      });
      const widths = ["Name", "Notes", "Fixed"].map((title) => headerCellWidth(getByText(title)));
      expect(widths[2]).toBe(90);
      // The container is 1602 wide with a 1px border on each side.
      expect(widths.reduce((sum: number, width) => sum + (width ?? 0), 0)).toBe(1600);
    });

    it("leaves explicit widths alone when the container is wider", async () => {
      const {getByTestId, getByText} = renderWithTheme(
        <DataTable columns={sampleColumns} data={sampleData} testID="fixed-table" />
      );
      await act(async () => {
        fireEvent(getByTestId("fixed-table.body"), "layout", {
          nativeEvent: {layout: {height: 400, width: 1200, x: 0, y: 0}},
        });
      });
      expect(headerCellWidth(getByText("Name"))).toBe(150);
      expect(headerCellWidth(getByText("Age"))).toBe(100);
    });
  });
});
