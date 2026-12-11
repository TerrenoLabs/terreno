import {
  Box,
  Heading,
  Icon,
  isSupportedDesktopWidth,
  Spinner,
  Text,
  type TextColor,
  useStableCallback,
  useStoredState,
  useTheme,
} from "@terreno/ui";
import type {Href} from "expo-router";
import {router, usePathname} from "expo-router";
import React, {memo, useCallback, useEffect, useMemo, useState} from "react";
import {Pressable, useWindowDimensions} from "react-native";
import {SafeAreaView} from "react-native-safe-area-context";
import {type AdminBreadcrumbSegment, AdminBreadcrumbs} from "./AdminBreadcrumbs";
import {mergeAdminCustomScreens, useAdminHostScreens} from "./adminContext";
import {isAdminPageForbiddenError} from "./adminPageAccess";
import {
  type AdminSidebarGroup,
  adminScreenGroupTestId,
  buildAdminSidebarGroups,
  UNGROUPED_MODELS_GROUP,
} from "./adminShellNav";
import {isAuditLogModel} from "./isAuditLogModel";
import type {AdminConfigResponse, AdminCustomScreen, AdminModelConfig} from "./types";
import {resolveAdminBases} from "./types";
import {useAdminConfig} from "./useAdminConfig";

/** Sidebar chrome for the admin shell. */
export type AdminShellSidebarVariant = "clinical" | "colorful";

export interface AdminShellProps {
  /** @deprecated Use `apiBase`/`routeBase`. */
  baseUrl?: string;
  apiBase?: string;
  /** Breadcrumb segments for the top bar */
  breadcrumbs?: AdminBreadcrumbSegment[];
  /** Path to configuration screen (e.g. "/configuration") */
  configurationPath?: string;
  /** Path to version / build metadata screen. Default matches admin-spa's `/version-config` route. */
  versionConfigPath?: string;
  /** Main column content */
  children: React.ReactNode;
  /** Optional footer (e.g. signed-in user) */
  footer?: React.ReactNode;
  /** Optional right side of the top bar (e.g. primary action for the current screen). */
  headerActions?: React.ReactNode;
  /** Path to RBAC roles screen (e.g. "/roles") */
  rolesPath?: string;
  /** Path to the platform organization directory. Only shown to organization operators. */
  organizationDirectoryPath?: string;
  /** Organization switcher rendered above sidebar navigation. */
  organizationSwitcher?: React.ReactNode;
  /** Whether the current user may list every organization. */
  isOrganizationOperator?: boolean;
  routeBase?: string;
  /** Extra custom screens merged with backend config for nav cards */
  customScreens?: AdminCustomScreen[];
  /** Sidebar look: `colorful` (teal rail) vs `clinical` (light bordered rail). */
  sidebarVariant?: AdminShellSidebarVariant;
}

/** Storage key for the sidebar sections an admin collapsed on this device. */
export const ADMIN_SIDEBAR_COLLAPSED_KEY = "terreno-admin-sidebar-collapsed";

const NO_COLLAPSED_SECTIONS: string[] = [];

/** Colors for one sidebar variant, so every row reads the same way on either rail. */
interface SidebarPalette {
  activeBackground: string;
  emptyColor: TextColor;
  headerColor: TextColor;
  headerOpacity: number;
  itemColor: TextColor;
}

const useSidebarPalette = (sidebarVariant: AdminShellSidebarVariant): SidebarPalette => {
  const {theme} = useTheme();
  if (sidebarVariant === "colorful") {
    return {
      activeBackground: "rgba(255, 255, 255, 0.18)",
      emptyColor: "inverted",
      headerColor: "inverted",
      headerOpacity: 0.72,
      itemColor: "inverted",
    };
  }
  return {
    activeBackground: theme.surface.secondaryExtraLight,
    emptyColor: "secondaryLight",
    headerColor: "secondaryLight",
    headerOpacity: 1,
    itemColor: "primary",
  };
};

/** One link in the rail. Indented under its section header; the current page is highlighted. */
const NavButton: React.FC<{
  isActive?: boolean;
  label: string;
  onPress: () => void;
  palette: SidebarPalette;
  testID?: string;
}> = ({isActive = false, label, onPress, palette, testID}) => (
  <Box
    accessibilityHint={`Open ${label}`}
    accessibilityLabel={label}
    accessibilityState={{selected: isActive}}
    dangerouslySetInlineStyle={{
      __style: {
        backgroundColor: isActive ? palette.activeBackground : "transparent",
        borderRadius: 6,
        paddingBottom: 6,
        paddingLeft: 10,
        paddingRight: 8,
        paddingTop: 6,
      },
    }}
    onClick={onPress}
    testID={testID}
  >
    <Text bold={isActive} color={palette.itemColor} size="sm">
      {label}
    </Text>
  </Box>
);

/**
 * Collapsible sidebar section: a small uppercase header with a chevron, then its links. When
 * nothing is left to list, it shows a gray empty line instead of a bare header.
 */
const NavSection: React.FC<{
  children?: React.ReactNode;
  emptyText: string;
  isCollapsed: boolean;
  isEmpty: boolean;
  label: string;
  onToggle: () => void;
  palette: SidebarPalette;
  testID: string;
}> = ({children, emptyText, isCollapsed, isEmpty, label, onToggle, palette, testID}) => (
  <Box direction="column" testID={testID}>
    <Pressable
      accessibilityHint={isCollapsed ? `Show ${label} links` : `Hide ${label} links`}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{expanded: !isCollapsed}}
      aria-expanded={!isCollapsed}
      onPress={onToggle}
      style={{
        alignItems: "center",
        flexDirection: "row",
        justifyContent: "space-between",
        opacity: palette.headerOpacity,
        paddingBottom: 4,
        paddingLeft: 4,
        paddingRight: 4,
        paddingTop: 4,
      }}
      testID={`${testID}-toggle`}
    >
      <Text bold color={palette.headerColor} size="sm">
        {label.toUpperCase()}
      </Text>
      <Icon
        color={palette.headerColor}
        iconName={isCollapsed ? "chevron-right" : "chevron-down"}
        size="sm"
      />
    </Pressable>
    {isCollapsed ? null : (
      <Box direction="column" gap={1} marginTop={1}>
        {isEmpty ? (
          <Box
            dangerouslySetInlineStyle={{__style: {opacity: 0.7, paddingLeft: 10}}}
            paddingY={1}
            testID={`${testID}-empty`}
          >
            <Text color={palette.emptyColor} italic size="sm">
              {emptyText}
            </Text>
          </Box>
        ) : (
          children
        )}
      </Box>
    )}
  </Box>
);

const isFeatureFlagModel = (model: AdminModelConfig): boolean => {
  return model.name === "FeatureFlag" || model.displayName === "Feature Flags";
};

const isJobsScreen = (screen: AdminCustomScreen): boolean => {
  return screen.name === "jobs";
};

const slugifySection = (label: string): string => label.trim().toLowerCase().replace(/\s+/g, "-");

/** Collapse-state id for a sidebar group, shared by the group and its empty placeholder. */
const groupSectionId = (group: string): string => `group:${slugifySection(group)}`;

interface AdminShellSidebarNavProps {
  collapsedSections: string[];
  configurationPath?: string;
  currentPath: string;
  footer?: React.ReactNode;
  isOrganizationOperator?: boolean;
  jobsScreen?: AdminCustomScreen;
  migrationsEnabled: boolean;
  navigate: (path: string) => void;
  onNavigate?: () => void;
  onToggleSection: (sectionId: string) => void;
  organizationDirectoryPath?: string;
  organizationSwitcher?: React.ReactNode;
  platformTools: NonNullable<AdminConfigResponse["platformTools"]>;
  rolesPath?: string;
  routeBase: string;
  scripts: {name: string}[];
  sidebarGroups: AdminSidebarGroup[];
  sidebarVariant: AdminShellSidebarVariant;
  ungroupedScreens: AdminCustomScreen[];
  versionConfigPath: string;
}

/** Joins the route base and a sidebar path the same way `navigate` does, for active matching. */
const joinRoute = (routeBase: string, path: string): string => {
  const prefix = routeBase.endsWith("/") ? routeBase.slice(0, -1) : routeBase;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${prefix}${normalized}`;
};

const DEFAULT_PLATFORM_TOOLS: NonNullable<AdminConfigResponse["platformTools"]> = {
  configuration: true,
  roles: true,
  scripts: true,
  version: true,
};

const NO_SCRIPTS: {name: string}[] = [];

interface AdminShellNavData {
  jobsScreen?: AdminCustomScreen;
  platformTools: NonNullable<AdminConfigResponse["platformTools"]>;
  scripts: {name: string}[];
  sidebarGroups: AdminSidebarGroup[];
  ungroupedScreens: AdminCustomScreen[];
}

/** Sidebar data derived from the admin config. */
const buildAdminShellNavData = ({
  config,
  hostScreens,
  propCustomScreens,
}: {
  config: AdminConfigResponse;
  hostScreens: AdminCustomScreen[];
  propCustomScreens?: AdminCustomScreen[];
}): AdminShellNavData => {
  const backendScreens = config.customScreens ?? [];
  // Legacy `customScreens` prop entries only merge for pre-RBAC backends; frontend-only screens
  // registered on `AdminProvider.screens` always merge, after the backend's own screens.
  const allCustomScreens = mergeAdminCustomScreens(
    config.platformTools ? backendScreens : [...backendScreens, ...(propCustomScreens ?? [])],
    hostScreens
  );
  const {groups: sidebarGroups, ungroupedScreens} = buildAdminSidebarGroups({
    customScreens: allCustomScreens.filter((screen) => !isJobsScreen(screen)),
    models: config.models as AdminModelConfig[],
  });
  return {
    jobsScreen: allCustomScreens.find(isJobsScreen),
    platformTools: config.platformTools ?? DEFAULT_PLATFORM_TOOLS,
    scripts: config.scripts ?? NO_SCRIPTS,
    sidebarGroups,
    ungroupedScreens,
  };
};

const AdminShellSidebarNavComponent: React.FC<AdminShellSidebarNavProps> = ({
  collapsedSections,
  configurationPath,
  currentPath,
  footer,
  isOrganizationOperator,
  jobsScreen,
  migrationsEnabled,
  navigate,
  onNavigate,
  onToggleSection,
  organizationDirectoryPath,
  organizationSwitcher,
  platformTools,
  rolesPath,
  routeBase,
  scripts,
  sidebarGroups,
  sidebarVariant,
  ungroupedScreens,
  versionConfigPath,
}) => {
  const palette = useSidebarPalette(sidebarVariant);
  const models = sidebarGroups.flatMap(({models: groupModels}) => groupModels);
  const auditLogModel = models.find(isAuditLogModel);
  const featureFlagModel = models.find(isFeatureFlagModel);
  // Platform lifts the audit log and feature flags out of their groups. A group left with
  // nothing else has nothing to show, so it is dropped rather than drawn empty.
  const visibleSidebarGroups = sidebarGroups
    .map(({customScreens, group, models: groupModels}) => ({
      customScreens,
      group,
      models: groupModels.filter((model) => !isAuditLogModel(model) && !isFeatureFlagModel(model)),
    }))
    .filter(
      ({customScreens, models: groupModels}) => customScreens.length > 0 || groupModels.length > 0
    );
  const hasAnyModels = visibleSidebarGroups.some(({models: groupModels}) => groupModels.length > 0);
  const hasModelsSection = visibleSidebarGroups.some(({group}) => group === UNGROUPED_MODELS_GROUP);
  const hasAnyScreens =
    ungroupedScreens.length > 0 ||
    visibleSidebarGroups.some(({customScreens}) => customScreens.length > 0);

  const isCollapsed = (sectionId: string): boolean => collapsedSections.includes(sectionId);

  const isActivePath = (path: string): boolean => {
    const target = joinRoute(routeBase, path);
    if (path === "/") {
      return currentPath === target || currentPath === `${target}/` || currentPath === routeBase;
    }
    return currentPath === target || currentPath.startsWith(`${target}/`);
  };

  const runNav = useCallback(
    (action: () => void): void => {
      action();
      onNavigate?.();
    },
    [onNavigate]
  );

  const renderLink = ({
    label,
    path,
    testID,
    usePush,
  }: {
    label: string;
    path: string;
    testID: string;
    usePush?: boolean;
  }): React.ReactElement => (
    <NavButton
      isActive={usePush ? currentPath === path : isActivePath(path)}
      key={testID}
      label={label}
      onPress={() => {
        runNav(() => {
          if (usePush) {
            router.push(path as Href);
            return;
          }
          navigate(path);
        });
      }}
      palette={palette}
      testID={testID}
    />
  );

  const platformLinks: React.ReactElement[] = [];
  if (platformTools.scripts && scripts.length > 0) {
    platformLinks.push(
      renderLink({label: "Scripts", path: "/__scripts", testID: "admin-shell-nav-scripts"})
    );
  }
  if (migrationsEnabled) {
    platformLinks.push(
      renderLink({label: "Migrations", path: "/__migrations", testID: "admin-shell-nav-migrations"})
    );
  }
  if (platformTools.roles && rolesPath) {
    platformLinks.push(
      renderLink({label: "Roles", path: rolesPath, testID: "admin-shell-nav-roles"})
    );
  }
  if (platformTools.version && versionConfigPath) {
    platformLinks.push(
      renderLink({label: "Version", path: versionConfigPath, testID: "admin-shell-nav-version"})
    );
  }
  if (auditLogModel) {
    platformLinks.push(
      renderLink({
        label: "Audit Log",
        path: `/${auditLogModel.name}`,
        testID: "admin-shell-nav-audit-log",
      })
    );
  }
  if (featureFlagModel) {
    platformLinks.push(
      renderLink({
        label: "Feature Flags",
        path: `/${featureFlagModel.name}`,
        testID: "admin-shell-nav-feature-flags",
      })
    );
  }
  if (jobsScreen) {
    platformLinks.push(
      renderLink({
        label: jobsScreen.displayName,
        path: `/${jobsScreen.name}`,
        testID: "admin-shell-nav-jobs",
      })
    );
  }
  if (platformTools.configuration && configurationPath) {
    platformLinks.push(
      renderLink({
        label: "Configuration",
        path: configurationPath,
        testID: "admin-shell-nav-configuration",
        usePush: true,
      })
    );
  }

  return (
    <>
      <Box direction="column" flex="grow" gap={4} minHeight={0} overflow="scrollY">
        {organizationSwitcher ? (
          <Box paddingX={1} testID="admin-shell-organization-switcher">
            {organizationSwitcher}
          </Box>
        ) : null}
        <Box direction="column" gap={1}>
          {renderLink({label: "Home", path: "/", testID: "admin-shell-nav-home"})}
          {isOrganizationOperator && organizationDirectoryPath
            ? renderLink({
                label: "Organizations",
                path: organizationDirectoryPath,
                testID: "admin-shell-nav-organizations",
              })
            : null}
        </Box>
        <Box direction="column" gap={4} testID="admin-shell-nav-models">
          {visibleSidebarGroups.map(({customScreens, group, models: groupModels}) => {
            const sectionId = groupSectionId(group);
            return (
              <NavSection
                emptyText="No models"
                isCollapsed={isCollapsed(sectionId)}
                isEmpty={customScreens.length === 0 && groupModels.length === 0}
                key={group}
                label={group}
                onToggle={() => onToggleSection(sectionId)}
                palette={palette}
                testID={adminScreenGroupTestId(group)}
              >
                {customScreens.map((screen) =>
                  renderLink({
                    label: screen.displayName,
                    path: `/${screen.name}`,
                    testID: `admin-shell-nav-screen-${screen.name}`,
                  })
                )}
                {groupModels.map((model) =>
                  renderLink({
                    label: model.displayName,
                    path: `/${model.name}`,
                    testID: `admin-shell-nav-model-${model.name}`,
                  })
                )}
              </NavSection>
            );
          })}
          {!hasAnyModels && !hasModelsSection ? (
            <NavSection
              emptyText="No models"
              isCollapsed={isCollapsed(groupSectionId(UNGROUPED_MODELS_GROUP))}
              isEmpty
              label={UNGROUPED_MODELS_GROUP}
              onToggle={() => onToggleSection(groupSectionId(UNGROUPED_MODELS_GROUP))}
              palette={palette}
              testID={adminScreenGroupTestId(UNGROUPED_MODELS_GROUP)}
            />
          ) : null}
        </Box>
        {ungroupedScreens.length > 0 || !hasAnyScreens ? (
          <NavSection
            emptyText="No screens"
            isCollapsed={isCollapsed("screens")}
            isEmpty={ungroupedScreens.length === 0}
            label="Screens"
            onToggle={() => onToggleSection("screens")}
            palette={palette}
            testID="admin-shell-nav-screens"
          >
            {ungroupedScreens.map((screen) =>
              renderLink({
                label: screen.displayName,
                path: `/${screen.name}`,
                testID: `admin-shell-nav-screen-${screen.name}`,
              })
            )}
          </NavSection>
        ) : null}
        <Box flex="grow" />
        {platformLinks.length > 0 ? (
          <NavSection
            emptyText="No tools"
            isCollapsed={isCollapsed("platform")}
            isEmpty={false}
            label="Platform"
            onToggle={() => onToggleSection("platform")}
            palette={palette}
            testID="admin-shell-nav-platform"
          >
            {platformLinks}
          </NavSection>
        ) : null}
      </Box>
      {footer ? <Box marginTop={4}>{footer}</Box> : null}
    </>
  );
};

// Memoized: the shell re-renders on every routed-screen and breadcrumb change, and the sidebar
// depends only on the config, the current path, and the collapsed sections.
const AdminShellSidebarNav = memo(AdminShellSidebarNavComponent);
AdminShellSidebarNav.displayName = "AdminShellSidebarNav";

/**
 * Admin UI v2 shell: grouped sidebar navigation, optional breadcrumbs, and main area.
 *
 * Intended for standalone admin SPA or embedded admin: pair with list/table/form screens
 * as `children`. Fetches `/admin/config` once for the sidebar (Platform, grouped Models, Screens).
 *
 * Below the desktop floor (web `lg` / native `xl`, 1024pt), the fixed sidebar becomes a
 * hamburger-triggered left slide-over drawer.
 *
 * For Expo Router admin roots, prefer {@link AdminShellLayout}: it wraps `children` in a flex
 * main column so a nested `<Stack />` fills the area beside the sidebar without repeating layout
 * boilerplate in each app.
 */
export const AdminShell: React.FC<AdminShellProps> = ({
  apiBase,
  baseUrl,
  breadcrumbs,
  children,
  configurationPath,
  customScreens: propCustomScreens,
  footer,
  headerActions,
  isOrganizationOperator,
  organizationDirectoryPath,
  organizationSwitcher,
  rolesPath,
  routeBase,
  sidebarVariant: requestedSidebarVariant = "colorful",
  versionConfigPath = "/version-config",
}) => {
  const {colorScheme, theme} = useTheme();
  // The colorful rail's inverted labels have no dark palette, so dark mode uses the clinical rail.
  const sidebarVariant: AdminShellSidebarVariant =
    colorScheme === "dark" ? "clinical" : requestedSidebarVariant;
  const {width: windowWidth} = useWindowDimensions();
  const isMobileLayout = !isSupportedDesktopWidth({width: windowWidth});
  const [isNavOpen, setIsNavOpen] = useState(false);
  const {apiBase: resolvedApiBase, routeBase: resolvedRouteBase} = resolveAdminBases({
    apiBase,
    baseUrl,
    routeBase,
  });
  const {config, error, isLoading} = useAdminConfig(resolvedApiBase);
  const hostScreens = useAdminHostScreens();
  const currentPath = usePathname() ?? "";
  // Every section starts open; only the ones an admin collapses are remembered on this device.
  const [storedCollapsedSections, setStoredCollapsedSections] = useStoredState<string[]>(
    ADMIN_SIDEBAR_COLLAPSED_KEY,
    NO_COLLAPSED_SECTIONS
  );
  // A toggle made before storage finishes loading stays local, so the late read cannot undo it.
  const [toggledCollapsedSections, setToggledCollapsedSections] = useState<string[] | null>(null);
  const collapsedSections =
    toggledCollapsedSections ?? storedCollapsedSections ?? NO_COLLAPSED_SECTIONS;

  // Stable so the memoized sidebar keeps its props: `useStoredState`'s setter is a new function
  // on every render.
  const toggleSection = useStableCallback((sectionId: string): void => {
    const next = collapsedSections.includes(sectionId)
      ? collapsedSections.filter((id) => id !== sectionId)
      : [...collapsedSections, sectionId];
    setToggledCollapsedSections(next);
    void setStoredCollapsedSections(next);
  });

  const navigate = useCallback(
    (path: string) => {
      const prefix = resolvedRouteBase.endsWith("/")
        ? resolvedRouteBase.slice(0, -1)
        : resolvedRouteBase;
      const normalized = path.startsWith("/") ? path : `/${path}`;
      const href = `${prefix}${normalized}` as Href;
      router.push(href);
    },
    [resolvedRouteBase]
  );

  const closeNav = useCallback((): void => {
    setIsNavOpen(false);
  }, []);

  const openNav = useCallback((): void => {
    setIsNavOpen(true);
  }, []);

  // Derived once per config so the memoized sidebar keeps its props across navigations.
  const navData = useMemo(
    (): AdminShellNavData | undefined =>
      config ? buildAdminShellNavData({config, hostScreens, propCustomScreens}) : undefined,
    [config, hostScreens, propCustomScreens]
  );

  // Close the mobile drawer when the viewport returns to desktop width.
  useEffect(() => {
    if (!isMobileLayout && isNavOpen) {
      setIsNavOpen(false);
    }
  }, [isMobileLayout, isNavOpen]);

  if (isLoading) {
    return (
      <Box
        alignItems="center"
        flex="grow"
        justifyContent="center"
        padding={6}
        testID="admin-shell-loading"
      >
        <Spinner />
      </Box>
    );
  }

  if (error || !config || !navData) {
    if (isAdminPageForbiddenError(error)) {
      return (
        <Box padding={4} testID="admin-shell-forbidden">
          <Text color="error">
            You do not have permission to open the admin page. Grant the admin:access permission.
          </Text>
        </Box>
      );
    }
    return (
      <Box padding={4} testID="admin-shell-error">
        <Text color="error">Failed to load admin configuration.</Text>
      </Box>
    );
  }

  const {jobsScreen, platformTools, scripts, sidebarGroups, ungroupedScreens} = navData;

  const sidebarIsColorful = sidebarVariant === "colorful";
  const showTopBar = Boolean(headerActions) || Boolean(breadcrumbs && breadcrumbs.length > 0);

  const sidebarNavProps: AdminShellSidebarNavProps = {
    collapsedSections,
    configurationPath,
    currentPath,
    footer,
    isOrganizationOperator,
    jobsScreen,
    migrationsEnabled: Boolean(config.migrations?.enabled),
    navigate,
    onToggleSection: toggleSection,
    organizationDirectoryPath,
    organizationSwitcher,
    platformTools,
    rolesPath,
    routeBase: resolvedRouteBase,
    scripts,
    sidebarGroups,
    sidebarVariant,
    ungroupedScreens,
    versionConfigPath,
  };

  const sidebarChromeProps = {
    border: sidebarIsColorful ? undefined : ("default" as const),
    color: sidebarIsColorful ? ("secondaryDark" as const) : ("base" as const),
  };

  return (
    <SafeAreaView edges={["top", "bottom"]} style={{flex: 1}}>
      <Box
        dangerouslySetInlineStyle={{
          __style: {position: "relative"},
        }}
        direction="row"
        flex="grow"
        minHeight="100%"
        testID="admin-shell"
      >
        {!isMobileLayout ? (
          <Box
            {...sidebarChromeProps}
            direction="column"
            gap={3}
            padding={3}
            testID="admin-shell-sidebar"
            width={280}
          >
            <Heading {...(sidebarIsColorful ? {color: "inverted"} : {})} size="sm">
              Admin
            </Heading>
            <AdminShellSidebarNav {...sidebarNavProps} />
          </Box>
        ) : null}
        <Box
          dangerouslySetInlineStyle={{
            __style: {
              // Dark baseAlternate equals base in the Figma modes, so cards need a darker canvas.
              backgroundColor:
                colorScheme === "dark" ? theme.primitives.neutral900 : theme.primitives.neutral050,
            },
          }}
          direction="column"
          flex="grow"
          minWidth={0}
        >
          {isMobileLayout ? (
            <Box
              alignItems="center"
              borderBottom="default"
              color="base"
              direction="row"
              gap={2}
              padding={2}
              testID="admin-shell-mobile-header"
            >
              <Box
                accessibilityHint="Opens the admin navigation menu"
                accessibilityLabel="Open navigation menu"
                onClick={openNav}
                padding={1}
                testID="admin-shell-menu-button"
              >
                <Icon color="primary" iconName="bars" size="md" />
              </Box>
              <Heading size="sm">Admin</Heading>
            </Box>
          ) : null}
          {showTopBar ? (
            <Box
              alignItems="center"
              borderBottom="default"
              color="base"
              dangerouslySetInlineStyle={{
                __style: {
                  paddingBottom: 12,
                  paddingLeft: 28,
                  paddingRight: 28,
                  paddingTop: 12,
                },
              }}
              direction="row"
              justifyContent="between"
              minWidth={0}
              testID="admin-shell-top-bar"
            >
              <Box flex="grow" minWidth={0}>
                {breadcrumbs && breadcrumbs.length > 0 ? (
                  <AdminBreadcrumbs segments={breadcrumbs} />
                ) : (
                  <Box />
                )}
              </Box>
              {headerActions ? (
                <Box flex="shrink" marginLeft={3}>
                  {headerActions}
                </Box>
              ) : null}
            </Box>
          ) : null}
          <Box
            alignItems="stretch"
            flex="grow"
            minHeight={0}
            testID="admin-shell-main"
            width="100%"
          >
            <Box
              alignSelf="center"
              dangerouslySetInlineStyle={{
                __style: {
                  boxSizing: "border-box",
                  maxWidth: 1280,
                  // react-native-web drops multi-value padding ("24px 28px 80px"), which left
                  // every admin page flush against the sidebar. Longhand values match the top bar.
                  paddingBottom: 80,
                  paddingLeft: 28,
                  paddingRight: 28,
                  paddingTop: 24,
                  width: "100%",
                },
              }}
              flex="grow"
              minHeight={0}
              testID="admin-shell-content"
              width="100%"
            >
              <Box flex="grow" minHeight={0}>
                {children}
              </Box>
            </Box>
          </Box>
        </Box>
        {isMobileLayout && isNavOpen ? (
          <Box
            dangerouslySetInlineStyle={{
              __style: {
                bottom: 0,
                left: 0,
                position: "absolute",
                right: 0,
                top: 0,
                zIndex: 1000,
              },
            }}
            direction="row"
            testID="admin-shell-drawer"
          >
            <Box
              {...sidebarChromeProps}
              direction="column"
              gap={3}
              padding={3}
              testID="admin-shell-drawer-panel"
              width={280}
            >
              <Box alignItems="center" direction="row" justifyContent="between">
                <Heading {...(sidebarIsColorful ? {color: "inverted"} : {})} size="sm">
                  Admin
                </Heading>
                <Box
                  accessibilityHint="Closes the admin navigation menu"
                  accessibilityLabel="Close navigation menu"
                  onClick={closeNav}
                  padding={1}
                  testID="admin-shell-drawer-close"
                >
                  <Icon
                    color={sidebarIsColorful ? "inverted" : "primary"}
                    iconName="xmark"
                    size="md"
                  />
                </Box>
              </Box>
              <AdminShellSidebarNav {...sidebarNavProps} onNavigate={closeNav} />
            </Box>
            <Box
              accessibilityHint="Dismisses the navigation menu"
              accessibilityLabel="Dismiss navigation menu"
              dangerouslySetInlineStyle={{
                __style: {backgroundColor: "rgba(0, 0, 0, 0.45)", flex: 1},
              }}
              flex="grow"
              onClick={closeNav}
              testID="admin-shell-drawer-backdrop"
            />
          </Box>
        ) : null}
      </Box>
    </SafeAreaView>
  );
};
