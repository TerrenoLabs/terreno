// noExplicitAny: test harness doubles
// biome-ignore-all lint/suspicious/noExplicitAny: test harness doubles
import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import {assert} from "chai";
import React from "react";
import type {ScaledSize} from "react-native";
import {Text, useWindowDimensions} from "react-native";
import {SafeAreaView} from "react-native-safe-area-context";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";
import type {AdminConfigResponse, AdminModelConfig} from "./types";

const mockRouterPush = mock((_href: string) => {});
const pathnameState = {value: "/admin"};

mock.module("expo-router", () => ({
  router: {push: mockRouterPush},
  usePathname: () => pathnameState.value,
}));

const configState: {
  config: AdminConfigResponse | null;
  error: Error | null;
  isLoading: boolean;
} = {
  config: null,
  error: null,
  isLoading: false,
};

mock.module("./useAdminConfig", () => ({
  useAdminConfig: () => ({
    config: configState.config,
    error: configState.error,
    isLoading: configState.isLoading,
  }),
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import {AdminProvider} from "./AdminProvider";
import {ADMIN_SIDEBAR_COLLAPSED_KEY, AdminShell} from "./AdminShell";

type WindowDimensionsImpl = () => ScaledSize;
type MockableUseWindowDimensions = WindowDimensionsImpl & {
  mockImplementation?: (impl: WindowDimensionsImpl) => void;
};

const getScaledSize =
  (width: number): WindowDimensionsImpl =>
  (): ScaledSize => ({
    fontScale: 1,
    height: 1000,
    scale: 2,
    width,
  });

const setWindowWidth = (width: number): (() => void) => {
  const useWindowDimensionsMock = useWindowDimensions as MockableUseWindowDimensions;
  const dimensionsImpl = getScaledSize(width);

  if (typeof useWindowDimensionsMock.mockImplementation === "function") {
    useWindowDimensionsMock.mockImplementation(dimensionsImpl);

    return (): void => {
      useWindowDimensionsMock.mockImplementation?.(getScaledSize(375));
    };
  }

  return (): void => {};
};

const buildConfig = (): AdminConfigResponse => ({
  customScreens: [],
  models: [
    {
      defaultSort: "-created",
      displayName: "Todos",
      fields: {title: {required: true, type: "string"}},
      listFields: ["title"],
      name: "Todo",
      routePath: "/admin/todos",
    },
  ],
  scripts: [{description: "Seed", name: "seed"}],
});

const platformModel = ({
  displayName,
  name,
  routePath,
}: Pick<AdminModelConfig, "displayName" | "name" | "routePath">): AdminModelConfig => ({
  defaultSort: "-created",
  displayName,
  fields: {name: {required: true, type: "string"}},
  group: "Platform",
  listFields: ["name"],
  name,
  routePath,
});

describe("AdminShell", () => {
  let restoreWindowWidth: (() => void) | undefined;

  beforeEach(() => {
    configState.config = buildConfig();
    configState.error = null;
    configState.isLoading = false;
    mockRouterPush.mockClear();
    pathnameState.value = "/admin";
    restoreWindowWidth = setWindowWidth(375);
  });

  afterEach(() => {
    restoreWindowWidth?.();
    restoreWindowWidth = undefined;
  });

  it("keeps the hamburger header between the old 768 cutoff and the desktop floor", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(800);

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(queryByTestId("admin-shell-sidebar")).toBeNull();
    expect(getByTestId("admin-shell-mobile-header")).toBeTruthy();
  });

  it("shows the fixed sidebar on desktop widths", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(getByTestId("admin-shell-sidebar")).toBeTruthy();
    expect(queryByTestId("admin-shell-menu-button")).toBeNull();
    expect(queryByTestId("admin-shell-mobile-header")).toBeNull();
  });

  it("shows organization directory navigation only to operators", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    const operator = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        isOrganizationOperator
        organizationDirectoryPath="/orgs"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );
    expect(operator.getByTestId("admin-shell-nav-organizations-clickable")).toBeTruthy();
    operator.unmount();

    const orgAdmin = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        isOrganizationOperator={false}
        organizationDirectoryPath="/orgs"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );
    expect(orgAdmin.queryByTestId("admin-shell-nav-organizations-clickable")).toBeNull();
  });

  it("shows a forbidden state when admin config returns 403", () => {
    configState.config = null;
    configState.error = {status: 403} as unknown as Error;
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(getByTestId("admin-shell-forbidden")).toBeTruthy();
    expect(queryByTestId("admin-shell-error")).toBeNull();
    expect(queryByTestId("admin-shell-sidebar")).toBeNull();
  });

  it("shows loading and generic error states", () => {
    configState.isLoading = true;
    let rendered = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );
    expect(rendered.getByTestId("admin-shell-loading")).toBeTruthy();
    rendered.unmount();

    configState.isLoading = false;
    configState.config = null;
    configState.error = new Error("network");
    rendered = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );
    expect(rendered.getByTestId("admin-shell-error")).toBeTruthy();
  });

  it("hides the fixed sidebar and shows a hamburger header below the desktop floor", () => {
    const {getByTestId, getByLabelText, queryByTestId, UNSAFE_root} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(queryByTestId("admin-shell-sidebar")).toBeNull();
    expect(getByTestId("admin-shell-mobile-header")).toBeTruthy();
    expect(getByTestId("admin-shell-menu-button-clickable")).toBeTruthy();
    expect(getByLabelText("Open navigation menu")).toBeTruthy();
    expect(UNSAFE_root.findAllByType(SafeAreaView)).toHaveLength(1);
  });

  it("opens and closes the navigation drawer from the hamburger menu", async () => {
    const {getByTestId, getByLabelText, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(queryByTestId("admin-shell-drawer")).toBeNull();

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-menu-button-clickable"));
    });

    expect(getByTestId("admin-shell-drawer")).toBeTruthy();
    expect(getByTestId("admin-shell-drawer-backdrop-clickable")).toBeTruthy();
    expect(getByLabelText("Close navigation menu")).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-drawer-close-clickable"));
    });

    expect(queryByTestId("admin-shell-drawer")).toBeNull();
  });

  it("closes the drawer when the backdrop is pressed", async () => {
    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-menu-button-clickable"));
    });
    expect(getByTestId("admin-shell-drawer")).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-drawer-backdrop-clickable"));
    });

    expect(queryByTestId("admin-shell-drawer")).toBeNull();
  });

  it("closes the drawer after selecting a navigation item", async () => {
    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-menu-button-clickable"));
    });
    expect(getByTestId("admin-shell-drawer")).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-home-clickable"));
    });

    expect(mockRouterPush).toHaveBeenCalled();
    expect(queryByTestId("admin-shell-drawer")).toBeNull();
  });

  it("renders the ordered Platform block last and removes its models from Models", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      models: [
        ...buildConfig().models,
        platformModel({
          displayName: "Audit Logs",
          name: "AdminAuditLog",
          routePath: "/admin/audit-logs",
        }),
        platformModel({
          displayName: "Feature Flags",
          name: "FeatureFlag",
          routePath: "/admin/feature-flags",
        }),
      ],
    };

    const {getByTestId, queryByTestId, queryByText} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    const platform = getByTestId("admin-shell-nav-platform");
    const platformLinkTestIDs = platform
      .findAll((node: ReactTestInstance) => typeof node.props.testID === "string")
      .map((node: ReactTestInstance) => node.props.testID)
      .filter((testID: string) => testID.startsWith("admin-shell-nav-"))
      .filter((testID: string) => !testID.endsWith("-clickable"))
      .filter((testID: string, index: number, testIDs: string[]) => {
        return testIDs.indexOf(testID) === index;
      });
    expect(platformLinkTestIDs).toEqual([
      "admin-shell-nav-platform",
      "admin-shell-nav-platform-toggle",
      "admin-shell-nav-scripts",
      "admin-shell-nav-roles",
      "admin-shell-nav-version",
      "admin-shell-nav-audit-log",
      "admin-shell-nav-feature-flags",
      "admin-shell-nav-configuration",
    ]);
    expect(queryByText("Tools")).toBeNull();
    expect(queryByTestId("admin-shell-nav-model-AdminAuditLog")).toBeNull();
    expect(queryByTestId("admin-shell-nav-model-FeatureFlag")).toBeNull();

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-audit-log-clickable"));
    });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/admin/AdminAuditLog");
  });

  it("lifts AuditEvent into Platform Audit Log", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      models: [
        ...buildConfig().models,
        platformModel({
          displayName: "Audit Log",
          name: "AuditEvent",
          routePath: "/admin/audit-events",
        }),
      ],
    };

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/admin/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-audit-log-clickable"));
    expect(queryByTestId("admin-shell-nav-model-AuditEvent")).toBeNull();
    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-audit-log-clickable"));
    });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/admin/AuditEvent");
  });

  it("shows Migrations in Platform when config.migrations.enabled", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      migrations: {enabled: true},
    };

    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/admin/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-migrations-clickable"));
    });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/admin/__migrations");
  });

  it("hides Migrations when config.migrations.enabled is omitted", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = buildConfig();

    const {queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/admin/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    expect(queryByTestId("admin-shell-nav-migrations")).toBeNull();
  });

  it("renders top chrome and navigates every desktop sidebar section", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [{displayName: "Reports", name: "reports"}],
    };
    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        breadcrumbs={[{href: "/admin", label: "Home"}, {label: "Todos"}]}
        configurationPath="/configuration"
        footer={<React.Fragment>Signed in</React.Fragment>}
        headerActions={<React.Fragment>New item</React.Fragment>}
        rolesPath="/roles"
        routeBase="/console/"
        sidebarVariant="clinical"
        versionConfigPath="/version"
      >
        <React.Fragment>Content</React.Fragment>
      </AdminShell>
    );

    expect(getByTestId("admin-shell-top-bar")).toBeTruthy();
    for (const testID of [
      "admin-shell-nav-model-Todo-clickable",
      "admin-shell-nav-screen-reports-clickable",
      "admin-shell-nav-scripts-clickable",
      "admin-shell-nav-roles-clickable",
      "admin-shell-nav-version-clickable",
      "admin-shell-nav-configuration-clickable",
    ]) {
      await act(async () => {
        fireEvent.press(getByTestId(testID));
      });
    }

    expect(mockRouterPush.mock.calls.map((call) => call[0])).toEqual([
      "/console/Todo",
      "/console/reports",
      "/console/__scripts",
      "/console/roles",
      "/console/version",
      "/configuration",
    ]);
  });

  it("hides built-in platform tools denied by backend RBAC metadata", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      platformTools: {
        configuration: false,
        roles: false,
        scripts: false,
        version: false,
      },
    };

    const {queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        customScreens={[{displayName: "Denied local screen", name: "denied"}]}
        rolesPath="/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNull(queryByTestId("admin-shell-nav-scripts"));
    assert.isNull(queryByTestId("admin-shell-nav-roles"));
    assert.isNull(queryByTestId("admin-shell-nav-version"));
    assert.isNull(queryByTestId("admin-shell-nav-configuration"));
    assert.isNull(queryByTestId("admin-shell-nav-screen-denied"));
  });

  it("shows only the platform tools and models granted to the current role", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      models: [
        {
          ...buildConfig().models[0],
          permissions: {create: false, delete: false, update: false},
        },
      ],
      platformTools: {
        configuration: false,
        roles: true,
        scripts: false,
        version: false,
      },
    };

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/roles"
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-model-Todo-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-roles-clickable"));
    assert.isNull(queryByTestId("admin-shell-nav-scripts"));
    assert.isNull(queryByTestId("admin-shell-nav-version"));
    assert.isNull(queryByTestId("admin-shell-nav-configuration"));
  });

  it("shows gray empty lines under Models and Screens when there is nothing to list", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      customScreens: [],
      models: [
        platformModel({
          displayName: "Audit Logs",
          name: "AdminAuditLog",
          routePath: "/admin/audit-logs",
        }),
        platformModel({
          displayName: "Feature Flags",
          name: "FeatureFlag",
          routePath: "/admin/feature-flags",
        }),
      ],
      scripts: [],
    };

    const {getByTestId, getByText, queryByText} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(getByText("MODELS")).toBeTruthy();
    expect(getByTestId("admin-shell-nav-group-models-empty")).toBeTruthy();
    expect(getByText("No models")).toBeTruthy();
    expect(getByText("SCREENS")).toBeTruthy();
    expect(getByText("No screens")).toBeTruthy();
    expect(queryByText("TOOLS")).toBeNull();
    expect(getByText("PLATFORM")).toBeTruthy();
  });

  it("lifts the jobs custom screen into Platform and keeps other screens", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [
        {displayName: "Comms", name: "comms"},
        {displayName: "Jobs", name: "jobs"},
      ],
      scripts: [],
    };

    const {getByTestId, queryByTestId, queryByText} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-jobs-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-screen-comms-clickable"));
    assert.isNull(queryByTestId("admin-shell-nav-screen-jobs"));
    assert.isNotNull(queryByText("SCREENS"));

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-jobs-clickable"));
    });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/admin/jobs");
  });

  it("shows a loading spinner while admin config is loading", () => {
    configState.config = null;
    configState.error = null;
    configState.isLoading = true;

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-loading"));
    assert.isNull(queryByTestId("admin-shell"));
    assert.isNull(queryByTestId("admin-shell-error"));
  });

  it("shows a generic error when admin config fails without a 403", () => {
    configState.config = null;
    configState.error = new Error("network");
    configState.isLoading = false;

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-error"));
    assert.isNull(queryByTestId("admin-shell-forbidden"));
    assert.isNull(queryByTestId("admin-shell-sidebar"));
  });

  it("renders children in the main column", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <Text testID="admin-shell-child">Child content</Text>
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-child"));
    assert.isNotNull(getByTestId("admin-shell-main"));

    // react-native-web drops a multi-value `padding` string, so the inset has to be longhand.
    const contentStyle = getByTestId("admin-shell-content").props.style as {
      padding?: unknown;
      paddingBottom?: number;
      paddingLeft?: number;
      paddingRight?: number;
      paddingTop?: number;
    };
    assert.strictEqual(contentStyle.paddingTop, 24);
    assert.strictEqual(contentStyle.paddingRight, 28);
    assert.strictEqual(contentStyle.paddingBottom, 80);
    assert.strictEqual(contentStyle.paddingLeft, 28);
    assert.isUndefined(contentStyle.padding);
  });

  it("renders the sidebar footer when provided", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        footer={<Text testID="admin-shell-footer">Signed in</Text>}
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-footer"));
  });

  it("renders the clinical sidebar variant on desktop", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin" sidebarVariant="clinical">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-sidebar"));
    assert.isNotNull(getByTestId("admin-shell-nav-home-clickable"));
  });

  it("shows the top bar with breadcrumbs and header actions", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        breadcrumbs={[{href: "/admin", label: "Admin"}, {label: "Todos"}]}
        headerActions={<Text testID="admin-shell-header-action">Create</Text>}
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-top-bar"));
    assert.isNotNull(getByTestId("admin-breadcrumbs"));
    assert.isNotNull(getByTestId("admin-shell-header-action"));
  });

  it("shows the top bar when only header actions are provided", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        headerActions={<Text testID="admin-shell-header-only">Save</Text>}
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-top-bar"));
    assert.isNotNull(getByTestId("admin-shell-header-only"));
    assert.isNull(queryByTestId("admin-breadcrumbs"));
  });

  it("navigates from sidebar model and platform links on desktop", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [{displayName: "Reports", name: "reports"}],
      platformTools: {
        configuration: true,
        roles: true,
        scripts: true,
        version: true,
      },
    };

    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        configurationPath="/admin/configuration"
        rolesPath="/roles"
        routeBase="/admin/"
        versionConfigPath="/version-config"
      >
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-model-Todo-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/Todo");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-screen-reports-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/reports");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-scripts-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/__scripts");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-roles-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/roles");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-version-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/version-config");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-configuration-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/configuration");
  });

  it("merges prop custom screens when backend config omits platformTools metadata", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [{displayName: "Backend screen", name: "backend-screen"}],
      scripts: [],
    };

    const {getByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        customScreens={[{displayName: "Local screen", name: "local-screen"}]}
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-screen-backend-screen-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-screen-local-screen-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-screens"));
  });

  it("uses only backend custom screens when platformTools metadata is present", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [{displayName: "Backend screen", name: "backend-screen"}],
      platformTools: {
        configuration: false,
        roles: false,
        scripts: false,
        version: false,
      },
    };

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell
        apiBase="/admin"
        customScreens={[{displayName: "Local screen", name: "local-screen"}]}
        routeBase="/admin"
      >
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-screen-backend-screen-clickable"));
    assert.isNull(queryByTestId("admin-shell-nav-screen-local-screen"));
  });

  it("routes audit-log and feature-flag models through platform links by route and display name", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      customScreens: [],
      models: [
        {
          defaultSort: "-created",
          displayName: "Feature Flags",
          fields: {name: {required: true, type: "string"}},
          listFields: ["name"],
          name: "Flags",
          routePath: "/admin/flags",
        },
        {
          defaultSort: "-created",
          displayName: "Audit Trail",
          fields: {action: {required: true, type: "string"}},
          listFields: ["action"],
          name: "Trail",
          routePath: "/admin/audit-log",
        },
      ],
      platformTools: {
        configuration: false,
        roles: false,
        scripts: false,
        version: false,
      },
      scripts: [],
    };

    const {getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-feature-flags-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/Flags");

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-audit-log-clickable"));
    });
    assert.equal(mockRouterPush.mock.calls.at(-1)?.[0], "/admin/Trail");
  });

  it("renders grouped custom screens inside matching model groups before model links", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [
        {displayName: "Overview", group: "Work", name: "announcements"},
        {displayName: "Ungrouped", name: "ungrouped"},
      ],
      models: [
        {
          ...buildConfig().models[0],
          group: "Work",
        },
      ],
      platformTools: {
        configuration: false,
        roles: false,
        scripts: false,
        version: false,
      },
      scripts: [],
    };

    const {getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-screen-announcements-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-model-Todo-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-screen-ungrouped-clickable"));
  });

  it("groups models under their configured sidebar group labels", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      models: [
        {
          ...buildConfig().models[0],
          group: "Work",
        },
        {
          defaultSort: "-created",
          displayName: "Users",
          fields: {email: {required: true, type: "string"}},
          group: "Accounts",
          listFields: ["email"],
          name: "User",
          routePath: "/admin/users",
        },
      ],
      platformTools: {
        configuration: false,
        roles: false,
        scripts: false,
        version: false,
      },
      scripts: [],
    };

    const {getByText, getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    assert.isNotNull(getByText("ACCOUNTS"));
    assert.isNotNull(getByText("WORK"));
    assert.isNotNull(getByTestId("admin-shell-nav-model-User-clickable"));
    assert.isNotNull(getByTestId("admin-shell-nav-model-Todo-clickable"));
  });

  it("renders grouped custom screens separately from ungrouped Screens", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [
        {displayName: "AI Requests", name: "ai-requests"},
        {displayName: "Prompts", group: "AI Observability", name: "ai-prompts"},
        {displayName: "Traces", group: "AI Observability", name: "ai-traces"},
        {displayName: "Review queue", group: "AI Observability", name: "ai-review"},
      ],
    };

    const {getByTestId, getByText} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    expect(getByTestId("admin-shell-nav-group-ai-observability")).toBeTruthy();
    expect(getByText("AI OBSERVABILITY")).toBeTruthy();
    expect(getByTestId("admin-shell-nav-screen-ai-prompts-clickable")).toBeTruthy();
    expect(getByTestId("admin-shell-nav-screen-ai-review-clickable")).toBeTruthy();
    expect(getByTestId("admin-shell-nav-screens")).toBeTruthy();
    expect(getByTestId("admin-shell-nav-screen-ai-requests-clickable")).toBeTruthy();
  });

  it("collapses a section on toggle and remembers it on this device", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    const setItem = AsyncStorage.setItem as unknown as ReturnType<typeof mock>;
    const getItem = AsyncStorage.getItem as unknown as ReturnType<typeof mock>;
    const stored = new Map<string, string>();
    setItem.mockClear();
    setItem.mockImplementation((key: string, value: string) => {
      stored.set(key, value);
      return Promise.resolve();
    });
    getItem.mockImplementation((key: string) => Promise.resolve(stored.get(key) ?? null));
    configState.config = {
      ...buildConfig(),
      models: [{...buildConfig().models[0], group: "Work"}],
    };

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    // Let the stored-state read settle so the toggle's write is not overwritten by it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Every section starts open.
    assert.isNotNull(getByTestId("admin-shell-nav-model-Todo-clickable"));
    expect(getByTestId("admin-shell-nav-group-work-toggle").props.accessibilityState).toEqual({
      expanded: true,
    });

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-group-work-toggle"));
    });

    assert.isNull(queryByTestId("admin-shell-nav-model-Todo-clickable"));
    expect(setItem).toHaveBeenCalledWith(
      ADMIN_SIDEBAR_COLLAPSED_KEY,
      JSON.stringify(["group:work"])
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-group-work-toggle"));
    });

    assert.isNotNull(getByTestId("admin-shell-nav-model-Todo-clickable"));
    expect(setItem).toHaveBeenLastCalledWith(ADMIN_SIDEBAR_COLLAPSED_KEY, JSON.stringify([]));
    setItem.mockImplementation(() => Promise.resolve());
    getItem.mockImplementation(() => Promise.resolve(null));
  });

  it("keeps a toggle made before the stored state finishes loading", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    const getItem = AsyncStorage.getItem as unknown as ReturnType<typeof mock>;
    let resolveRead: (value: string | null) => void = () => {};
    getItem.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRead = resolve;
        })
    );
    configState.config = {
      ...buildConfig(),
      models: [{...buildConfig().models[0], group: "Work"}],
    };

    const {getByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-group-work-toggle"));
    });
    await act(async () => {
      resolveRead(JSON.stringify([]));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.isNull(queryByTestId("admin-shell-nav-model-Todo-clickable"));
    expect(getByTestId("admin-shell-nav-group-work-toggle").props.accessibilityState).toEqual({
      expanded: false,
    });
  });

  it("shares collapse state between the empty Models placeholder and the Models group", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    const getItem = AsyncStorage.getItem as unknown as ReturnType<typeof mock>;
    getItem.mockImplementationOnce(() => Promise.resolve(JSON.stringify(["group:models"])));
    configState.config = {...buildConfig(), models: []};

    const {findByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    const toggle = await findByTestId("admin-shell-nav-group-models-toggle");
    await act(async () => {
      await Promise.resolve();
    });
    expect(toggle.props.accessibilityState).toEqual({expanded: false});
    assert.isNull(queryByTestId("admin-shell-nav-group-models-empty"));
  });

  it("starts a section collapsed when this device stored it collapsed", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    const getItem = AsyncStorage.getItem as unknown as ReturnType<typeof mock>;
    getItem.mockImplementationOnce(() => Promise.resolve(JSON.stringify(["platform"])));

    const {findByTestId, queryByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    const toggle = await findByTestId("admin-shell-nav-platform-toggle");
    await act(async () => {
      await Promise.resolve();
    });
    expect(toggle.props.accessibilityState).toEqual({expanded: false});
    assert.isNull(queryByTestId("admin-shell-nav-scripts-clickable"));
  });

  it("lists frontend-only screens registered on AdminProvider.screens", async () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    configState.config = {
      ...buildConfig(),
      customScreens: [{displayName: "Server reports", name: "reports"}],
      platformTools: {configuration: false, roles: false, scripts: false, version: false},
    };
    const DemoScreen: React.FC = () => <Text>demo</Text>;

    const {getByTestId, getByText, queryByText} = renderWithTheme(
      <AdminProvider
        apiBase="/admin"
        routeBase="/admin"
        screens={[
          {component: DemoScreen, displayName: "Feature demo", group: "Demos", name: "demo"},
          {component: DemoScreen, displayName: "Host reports", name: "reports"},
        ]}
      >
        <AdminShell apiBase="/admin" routeBase="/admin">
          <React.Fragment />
        </AdminShell>
      </AdminProvider>
    );

    assert.isNotNull(getByTestId("admin-shell-nav-group-demos"));
    assert.isNotNull(getByTestId("admin-shell-nav-screen-demo-clickable"));
    // The backend's entry for a shared name wins, so server-owned labels stay put.
    assert.isNotNull(getByText("Server reports"));
    assert.isNull(queryByText("Host reports"));

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-nav-screen-demo-clickable"));
    });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/admin/demo");
  });

  it("marks the link for the current route as selected", () => {
    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);
    pathnameState.value = "/admin/Todo/abc123";

    const {getByTestId} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    const isSelected = (testID: string): boolean => {
      return Boolean(getByTestId(`${testID}-clickable`).props.accessibilityState?.selected);
    };
    expect(isSelected("admin-shell-nav-model-Todo")).toBe(true);
    expect(isSelected("admin-shell-nav-home")).toBe(false);
  });

  it("closes the mobile drawer when the viewport expands to desktop width", async () => {
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <AdminShell apiBase="/admin" routeBase="/admin">
        <React.Fragment />
      </AdminShell>
    );

    await act(async () => {
      fireEvent.press(getByTestId("admin-shell-menu-button-clickable"));
    });
    assert.isNotNull(getByTestId("admin-shell-drawer"));

    restoreWindowWidth?.();
    restoreWindowWidth = setWindowWidth(1024);

    await act(async () => {
      rerender(
        <AdminShell apiBase="/admin" routeBase="/admin">
          <React.Fragment />
        </AdminShell>
      );
    });

    assert.isNull(queryByTestId("admin-shell-drawer"));
    assert.isNotNull(getByTestId("admin-shell-sidebar"));
  });
});
