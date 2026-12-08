import {
  type AdminHostScreen,
  AdminProvider,
  type AdminScreenWidgetProps,
  AdminShellLayout,
  AiPromptEditorScreenWidget,
  AiReviewBatchScreenWidget,
  AiTracesScreenWidget,
  OrgContextProvider,
  OrgSwitcher,
  organizationFromPath,
  useOptionalOrgContext,
} from "@terreno/admin-frontend";
import {canOpenAdminPage} from "@terreno/syncdb/app";
import {useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import {SyncDbProvider, useConflicts} from "@terreno/syncdb/react";
import {Box, Spinner, Text, useStoredState, useTheme} from "@terreno/ui";
import {Stack, ThemeProvider, usePathname} from "expo-router";
import React, {useEffect, useMemo, useState} from "react";
import {AdminFeatureMapScreen} from "@/components/AdminFeatureMapScreen";
import {ADMIN_ROUTE} from "@/constants/adminConstants";
import {useGetAuthMeQuery} from "@/store/apiSdk";
import {adminSyncDb, getAdminAuthHeaders, setAdminSyncOrganizationId} from "@/store/syncdb";
import {buildNavigationTheme} from "@/utils/navigationTheme";
import SyncLabScreen from "./SyncLabScreen";

const PLAYGROUND_GEMINI_KEY_HINT =
  "Save a Gemini API key on the Profile tab, then return here to run the playground.";

const MULTI_STAGE_GEMINI_KEY_HINT =
  "Save a Gemini API key on the Profile tab, then return here to run the multi-stage trace test.";

const ExamplePromptEditorScreen: React.FC<AdminScreenWidgetProps> = (props) => {
  const [geminiApiKey, , isGeminiApiKeyLoading] = useStoredState<string>("geminiApiKey", "");
  return (
    <AiPromptEditorScreenWidget
      {...props}
      apiKey={geminiApiKey || undefined}
      apiKeyLoading={isGeminiApiKeyLoading}
      playgroundApiKeyHint={PLAYGROUND_GEMINI_KEY_HINT}
    />
  );
};

const ExampleTracesScreen: React.FC<AdminScreenWidgetProps> = (props) => {
  const [geminiApiKey, , isGeminiApiKeyLoading] = useStoredState<string>("geminiApiKey", "");
  return (
    <AiTracesScreenWidget
      {...props}
      apiKey={geminiApiKey || undefined}
      apiKeyHint={MULTI_STAGE_GEMINI_KEY_HINT}
      apiKeyLoading={isGeminiApiKeyLoading}
    />
  );
};

const JUDGE_GEMINI_KEY_HINT =
  "Save a Gemini API key on the Profile tab, then return here to run LLM judges on this batch.";

const ExampleReviewBatchScreen: React.FC<AdminScreenWidgetProps> = (props) => {
  const [geminiApiKey, , isGeminiApiKeyLoading] = useStoredState<string>("geminiApiKey", "");
  return (
    <AiReviewBatchScreenWidget
      {...props}
      apiKey={geminiApiKey || undefined}
      apiKeyHint={JUDGE_GEMINI_KEY_HINT}
      apiKeyLoading={isGeminiApiKeyLoading}
    />
  );
};

/**
 * Frontend-only admin screens: each entry is the whole registration (component, sidebar label and
 * group). Every admin who can open /admin sees them. Declare a screen on the backend instead
 * (`AdminApp.customScreens` with `adminAccess`) when only some admins may open it.
 */
const ADMIN_HOST_SCREENS: AdminHostScreen[] = [
  {
    component: AdminFeatureMapScreen,
    description: "What this example admin demonstrates, section by section",
    displayName: "Admin feature map",
    group: "Developer tools",
    name: "feature-map",
  },
];

const BindAdminSyncOrganization: React.FC = () => {
  const organizationId = useOptionalOrgContext()?.organizationId;

  // Keep admin-window mutate payloads on the currently selected organization.
  useEffect(() => {
    setAdminSyncOrganizationId(organizationId);
    return (): void => {
      setAdminSyncOrganizationId(undefined);
    };
  }, [organizationId]);

  return null;
};

/**
 * Admin UI v2 shell for the whole `/admin/**` stack: sidebar (models, tools, screens) + main
 * column (stack navigator). `admin:access` is the only permission that opens this page.
 */
const AdminLayoutContent: React.FC = () => {
  const {userId} = useSession();
  const {data: profile, isLoading} = useGetAuthMeQuery(undefined, {skip: !userId});
  const syncConflicts = useConflicts();
  const [isAdminSyncReady, setIsAdminSyncReady] = useState(false);
  const [adminSyncError, setAdminSyncError] = useState<string | undefined>();
  const {colorScheme, theme} = useTheme();
  // Transparent screen containers let the AdminShell canvas show through in both schemes.
  const adminNavigationTheme = useMemo(
    () => buildNavigationTheme({background: "transparent", colorScheme, theme}),
    [colorScheme, theme]
  );
  const canOpen = canOpenAdminPage({
    admin: profile?.admin,
    permissions: profile?.permissions,
  });
  const roles = profile?.roles ?? [];
  const isOrganizationOperator = roles.includes("operator") || roles.includes("superadmin");
  const pathname = usePathname();
  const routeOrganization = useMemo(() => organizationFromPath(pathname), [pathname]);

  // Admin uses a separate window-mode client so admin rows never pollute the
  // owner-scoped product store and the socket can join `{collection}|admin`.
  useEffect(() => {
    if (!userId || isLoading || !canOpen) {
      return;
    }
    let isStopped = false;
    setIsAdminSyncReady(false);
    setAdminSyncError(undefined);
    adminSyncDb
      .start()
      .then(() => {
        if (!isStopped) {
          setAdminSyncError(undefined);
          setIsAdminSyncReady(true);
        }
      })
      .catch((error: unknown) => {
        if (!isStopped) {
          setAdminSyncError(error instanceof Error ? error.message : String(error));
        }
      });
    return (): void => {
      isStopped = true;
      void adminSyncDb.stop();
    };
  }, [canOpen, isLoading, userId]);

  if (userId && isLoading) {
    return (
      <Box
        alignItems="center"
        flex="grow"
        justifyContent="center"
        padding={6}
        testID="admin-page-loading"
      >
        <Spinner />
      </Box>
    );
  }

  if (userId && !canOpen) {
    return (
      <Box padding={4} testID="admin-page-forbidden">
        <Text>
          You do not have permission to open the admin page. Grant the admin:access permission.
        </Text>
      </Box>
    );
  }

  if (userId && !isAdminSyncReady) {
    return (
      <Box alignItems="center" flex="grow" justifyContent="center" padding={6}>
        {adminSyncError ? (
          <Text testID="admin-sync-error">Admin sync could not start: {adminSyncError}</Text>
        ) : (
          <Spinner />
        )}
      </Box>
    );
  }

  return (
    <AdminProvider
      apiBase={ADMIN_ROUTE}
      apiOrigin={baseUrl}
      getAuthHeaders={getAdminAuthHeaders}
      routeBase={ADMIN_ROUTE}
      screens={ADMIN_HOST_SCREENS}
      syncConflicts={syncConflicts}
      syncDb={adminSyncDb}
      widgets={{
        screens: {
          "ai-prompt-editor": ExamplePromptEditorScreen,
          "ai-review-batch": ExampleReviewBatchScreen,
          "ai-traces": ExampleTracesScreen,
          "sync-lab": SyncLabScreen,
        },
      }}
    >
      <OrgContextProvider initialOrganization={routeOrganization}>
        <BindAdminSyncOrganization />
        <AdminShellLayout
          apiBase={ADMIN_ROUTE}
          configurationPath="/admin/configuration"
          isOrganizationOperator={isOrganizationOperator}
          organizationDirectoryPath="/orgs"
          organizationSwitcher={<OrgSwitcher routeBase={ADMIN_ROUTE} />}
          rolesPath="/roles"
          routeBase={ADMIN_ROUTE}
          versionConfigPath="/version-config"
        >
          <ThemeProvider value={adminNavigationTheme}>
            <Stack
              screenOptions={{
                contentStyle: {backgroundColor: "transparent", flex: 1},
                headerShown: false,
              }}
            >
              <Stack.Screen name="index" options={{title: "Admin"}} />
              <Stack.Screen name="configuration" options={{title: "Configuration"}} />
              <Stack.Screen name="roles" options={{title: "Roles"}} />
              <Stack.Screen name="announcements/index" options={{title: "Announcements"}} />
              <Stack.Screen name="consent-forms/index" options={{title: "Consent forms"}} />
              <Stack.Screen name="consent-responses/index" options={{title: "Consent responses"}} />
              <Stack.Screen name="orgs/index" options={{title: "Organizations"}} />
              <Stack.Screen name="orgs/[orgId]/index" options={{title: "Organization settings"}} />
              <Stack.Screen name="orgs/[orgId]/members" options={{title: "Organization members"}} />
              <Stack.Screen name="users/[id]/security" options={{title: "User security"}} />
              <Stack.Screen name="[model]" options={{title: "Model"}} />
            </Stack>
          </ThemeProvider>
        </AdminShellLayout>
      </OrgContextProvider>
    </AdminProvider>
  );
};

const AdminLayout: React.FC = () => (
  <SyncDbProvider client={adminSyncDb}>
    <AdminLayoutContent />
  </SyncDbProvider>
);

export default AdminLayout;
