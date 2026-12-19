import FontAwesome from "@expo/vector-icons/FontAwesome";
import {useFonts} from "expo-font";
import {
  Slot,
  Stack,
  ThemeProvider,
  useGlobalSearchParams,
  useRouter,
  useSegments,
} from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import React, {
  type FC,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {Platform, StatusBar} from "react-native";
import {GestureHandlerRootView} from "react-native-gesture-handler";
import "react-native-reanimated";
import {OpenFeatureProvider} from "@openfeature/react-sdk";
import {registerTerrenoDevStorage} from "@terreno/syncdb";
import {installDevConsoleLogger, useUpgradeCheck} from "@terreno/syncdb/app";
import {SessionProvider, useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import {useTerrenoFeatureFlags} from "@terreno/syncdb/flags";
import {ApiClientProvider, SyncDbProvider} from "@terreno/syncdb/react";
import {
  AnnouncementNavigator,
  Banner,
  Box,
  Button,
  ConflictSheet,
  ConsentNavigator,
  Spinner,
  Text,
  UpgradeRequiredScreen,
  useTheme,
} from "@terreno/ui";
import {SyncConflictsProvider} from "@/components/SyncConflictsController";
import {SyncHealthToast} from "@/components/SyncHealthToast";
import {SyncLabRuntime} from "@/components/SyncLabRuntime";
import {AppThemeProvider} from "@/contexts/ThemePreferenceContext";
import {betterAuthClient} from "@/lib/betterAuth";
import {oauthHandoff} from "@/lib/oauthHandoff";
import {apiClient} from "@/store/apiClient";
import {useGetAuthMeQuery, usePostCommsPushTokensMutation} from "@/store/apiSdk";
import {registerExpoPushTokenSafely} from "@/store/registerExpoPushToken";
import {adminSyncDb, setSyncDbReady, syncDb} from "@/store/syncdb";
import {getCurrentExpoToken} from "@/store/utils";
import {buildNavigationTheme} from "@/utils/navigationTheme";
import {installExampleDevMcpCommands} from "../devMcpCommands";

installDevConsoleLogger({baseUrl});
registerTerrenoDevStorage({asyncStorage: true});
installExampleDevMcpCommands();

// useSession().logout signs both sync clients out (wiping local rows, `wipeOnSignOut`) before
// ending the auth session, while they still know the current user.
const SESSION_SYNC_DBS = [syncDb, adminSyncDb];

// Flags load through the request client and refresh when the server pushes
// `featureFlagsChanged` on the syncdb socket, so the app keeps a single socket.
const OpenFeatureBridge: FC<{children: ReactNode}> = ({children}) => {
  const bridgeUserId = useSession().userId ?? undefined;
  useTerrenoFeatureFlags({
    client: apiClient,
    skip: !bridgeUserId,
    socket: syncDb,
    userId: bridgeUserId,
  });
  return <OpenFeatureProvider domain="feature-flags">{children}</OpenFeatureProvider>;
};

const PushTokenRegistrar: FC = () => {
  const [postToken] = usePostCommsPushTokensMutation();

  const register = useCallback(async (): Promise<void> => {
    await registerExpoPushTokenSafely({
      getToken: getCurrentExpoToken,
      platform: Platform.OS,
      postToken: async (body) => postToken(body).unwrap(),
    });
  }, [postToken]);

  // Register the current device token once the session is available. Web has no Expo
  // push token, so registerExpoPushTokenSafely no-ops there without hitting the API.
  useEffect(() => {
    void register();
  }, [register]);

  return null;
};

export {ErrorBoundary} from "expo-router";

export const unstable_settings = {
  anchor: "(tabs)",
};

SplashScreen.preventAutoHideAsync();

const RootLayout = (): React.ReactElement | null => {
  const [loaded, error] = useFonts({
    SpaceMono: require("../assets/fonts/SpaceMono-Regular.ttf"),
    ...FontAwesome.font,
    heading: require("../assets/fonts/TitilliumWeb_600SemiBold.ttf"),
    "heading-bold": require("../assets/fonts/TitilliumWeb_700Bold.ttf"),
    "heading-semibold": require("../assets/fonts/TitilliumWeb_600SemiBold.ttf"),
    text: require("../assets/fonts/Nunito_400Regular.ttf"),
    "text-bold": require("../assets/fonts/Nunito_700Bold.ttf"),
    "text-bold-italic": require("../assets/fonts/Nunito_700Bold_Italic.ttf"),
    "text-medium": require("../assets/fonts/Nunito_500Medium.ttf"),
    "text-medium-italic": require("../assets/fonts/Nunito_500Medium_Italic.ttf"),
    "text-regular": require("../assets/fonts/Nunito_400Regular.ttf"),
    "text-regular-italic": require("../assets/fonts/Nunito_400Regular_Italic.ttf"),
  });

  useEffect(() => {
    if (error) {
      throw error;
    }
  }, [error]);

  if (!loaded) {
    return null;
  }

  return (
    <GestureHandlerRootView style={{flex: 1}}>
      <SessionProvider authClient={betterAuthClient} syncDbs={SESSION_SYNC_DBS}>
        <ApiClientProvider client={apiClient}>
          <AppThemeProvider openAPISpecUrl={`${baseUrl}/openapi.json`}>
            <RootLayoutNav />
          </AppThemeProvider>
        </ApiClientProvider>
      </SessionProvider>
    </GestureHandlerRootView>
  );
};

const ThemedStatusBar: FC = () => {
  const {colorScheme} = useTheme();
  return <StatusBar barStyle={colorScheme === "dark" ? "light-content" : "dark-content"} />;
};

const RootLayoutNav = (): React.ReactElement => {
  const {colorScheme, theme} = useTheme();
  const navigationTheme = useMemo(
    () => buildNavigationTheme({colorScheme, theme}),
    [colorScheme, theme]
  );

  // AppThemeProvider withholds this tree until the stored theme resolves, so the
  // splash stays up through that wait instead of uncovering a blank, wrong-scheme frame.
  useEffect(() => {
    void SplashScreen.hideAsync();
  }, []);
  const session = useSession();
  const userId = session.userId ?? undefined;
  // SessionProvider's startup session read is async (it awaits
  // authClient.getSession()), so userId is undefined for one or more render
  // passes on every fresh page load — including a deep link straight to a
  // route like /profile or /admin. Without gating on this flag, the auth
  // redirect effect below sees "no user yet" and replaces the URL with
  // /login before the session resolves, then bounces to the hardcoded
  // /(tabs) root once it does, silently discarding the originally requested
  // route.
  const isAuthLoading = session.isLoading;
  const [syncDbStartError, setSyncDbStartError] = useState<string | null>(null);
  const [syncDbStartAttempt, setSyncDbStartAttempt] = useState<number>(0);
  const {data: profile, isLoading: isProfileLoading} = useGetAuthMeQuery(undefined, {
    skip: !userId,
  });
  const segments = useSegments();
  const router = useRouter();
  const {request: oauthConsentRequest} = useGlobalSearchParams<{request?: string}>();
  // The MCP OAuth consent request a signed-out visitor is signing in for. Signing in remounts the
  // Stack (spinner, then ConsentNavigator), which resets it to "(tabs)", so the auth effect below
  // sends the user back to this request once they land there.
  const pendingOAuthConsentRequest = useRef<string | null>(null);
  const {
    canUpdate,
    isRequired,
    isWarning,
    onUpdate,
    requiredMessage,
    warningCheckCount,
    warningMessage,
  } = useUpgradeCheck({pollingIntervalMs: 300_000, recheckOnForeground: true});

  const handleRetrySyncDbStart = useCallback((): void => {
    setSyncDbStartError(null);
    setSyncDbStartAttempt((attempt) => attempt + 1);
  }, []);

  // Drop cached API responses whenever the signed-in user changes so one account
  // never sees another's profile or action results.
  useEffect(() => {
    apiClient.reset();
  }, [userId]);

  // SessionProvider reads the session on mount, before a bearer-mode social sign-in has
  // exchanged its one-time token. Re-read it once the handoff stores the bearer, or the app
  // would stay on the login screen.
  const {refresh: refreshSession} = session;
  useEffect(() => {
    void oauthHandoff.then((stored) => {
      if (stored) {
        void refreshSession();
      }
    });
  }, [refreshSession]);

  // Start the local-first syncdb client after login; stop on logout/unmount.
  // setSyncDbReady only flips true once start() resolves a user, so screens gated on
  // useSyncDbReady() don't call mutate() during the window where it would throw.
  //
  // A failed start() is terminal for writes — syncDbReady never flips, so the new-todo
  // form stays disabled — which is why the failure is surfaced with a retry affordance
  // instead of only logged. Bumping syncDbStartAttempt re-runs this effect, whose
  // cleanup stops the half-started client first so the retry begins from a clean state.
  useEffect(() => {
    if (!userId) {
      return;
    }
    let stopped = false;
    syncDb
      .start()
      .then(() => {
        if (!stopped) {
          setSyncDbStartError(null);
          setSyncDbReady(true);
        }
      })
      .catch((error: unknown) => {
        console.error("[syncdb] Failed to start client", error);
        if (!stopped) {
          setSyncDbStartError(error instanceof Error ? error.message : String(error));
        }
      });
    return (): void => {
      if (stopped) {
        return;
      }
      stopped = true;
      setSyncDbReady(false);
      syncDb.stop().catch((error: unknown) => {
        console.warn("[syncdb] Failed to stop client", error);
      });
    };
  }, [userId, syncDbStartAttempt]);

  useEffect(() => {
    // Don't redirect while the initial Better Auth session sync is still in
    // flight: userId is momentarily undefined on every fresh load (including
    // deep links to routes like /profile or /admin), and redirecting to
    // /login now would bounce straight back to the hardcoded /(tabs) root
    // once the session resolves, losing the originally requested route.
    if (isAuthLoading) {
      return;
    }

    const isLogin = segments[0] === "login";
    // /oauth/consent shows the login screen inline while signed out, so it is public too.
    const isPublicAuthPage =
      isLogin ||
      segments[0] === "oauth" ||
      segments[0] === "signup" ||
      segments[0] === "forgotPassword" ||
      segments[0] === "resetPassword" ||
      segments[0] === "verifyEmail" ||
      // Guest signing is public: the recipient has no app account.
      segments[0] === "sign";

    // Remember the consent request across sign-in: signing in remounts the Stack onto "(tabs)",
    // and the effect can run signed in while still on "oauth" before that remount lands, so the
    // request is only dropped once the user is sent back or goes somewhere else.
    if (segments[0] === "oauth") {
      if (!userId) {
        pendingOAuthConsentRequest.current = oauthConsentRequest ?? null;
      }
    } else if (segments[0] && segments[0] !== "(tabs)") {
      pendingOAuthConsentRequest.current = null;
    }

    if (userId && segments[0] === "(tabs)" && pendingOAuthConsentRequest.current) {
      const request = pendingOAuthConsentRequest.current;
      pendingOAuthConsentRequest.current = null;
      router.replace({params: {request}, pathname: "/oauth/consent"});
      return;
    }

    if (!userId && !isPublicAuthPage) {
      router.replace("/login");
    } else if (userId && segments[0] === "signup") {
      router.replace("/(tabs)");
    }
    // A signed-in user on /login stays: TerrenoLoginScreen finds the session, records the
    // sign-in method for this device (a social sign-in returns here), and navigates on itself.
  }, [userId, segments, router, isAuthLoading, oauthConsentRequest]);

  // Guest signing stands alone: no login redirect, consent gate, announcements or sync client,
  // and no access to the signed-in app's data, even when the browser also holds an app session.
  if (segments[0] === "sign") {
    return (
      <>
        <ThemedStatusBar />
        <Box flex="grow" testID="sign-guest-shell">
          <Slot />
        </Box>
      </>
    );
  }

  // Hold the navigator until the session (and, for signed-in users, the profile that
  // decides the ConsentNavigator wrapper below) has settled. The wrapper choice changes
  // the Stack's position in the React tree, and re-parenting unmounts and remounts the
  // Stack — a remounted Stack resets to its anchor "(tabs)", silently discarding
  // a deep-linked route like /profile or /admin. Rendering only once the tree shape is
  // final means the Stack mounts exactly once per auth state and keeps the requested URL.
  // Only a session load with no user yet holds it: a refresh or a sign-out while signed in
  // (the session's logout keeps the session until the server answers) leaves the current screen up.
  if ((isAuthLoading && !userId) || (Boolean(userId) && isProfileLoading)) {
    return (
      <Box alignItems="center" flex="grow" justifyContent="center" testID="app-auth-loading">
        <ThemedStatusBar />
        <Spinner />
      </Box>
    );
  }

  if (isRequired) {
    return (
      <>
        <ThemedStatusBar />
        <UpgradeRequiredScreen
          canUpdate={canUpdate}
          message={
            requiredMessage ?? "This version is no longer supported. Please update to continue."
          }
          onUpdate={onUpdate}
        />
      </>
    );
  }

  const warningBanner = isWarning ? (
    <Banner
      buttonOnClick={onUpdate}
      buttonText="Update"
      dismissible
      key={warningCheckCount}
      status="warning"
      text={warningMessage ?? "A new version is available. Please update for the best experience."}
    />
  ) : null;

  const stack = (
    <ThemeProvider value={navigationTheme}>
      <Stack
        screenOptions={{
          contentStyle: {backgroundColor: theme.surface.base},
          headerShown: false,
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="admin" />
        <Stack.Screen name="login" />
        <Stack.Screen name="signup" />
        <Stack.Screen name="forgotPassword" />
        <Stack.Screen name="resetPassword" />
        <Stack.Screen name="verifyEmail" />
        <Stack.Screen name="oauth/consent" />
        <Stack.Screen name="syncdb-debug" options={{presentation: "modal"}} />
        <Stack.Screen name="settings" />
        <Stack.Screen name="notifications" />
        <Stack.Screen name="consent-sign/[userId]" />
        <Stack.Screen name="todo-windows/index" />
        <Stack.Screen name="todo-browser" />
      </Stack>
    </ThemeProvider>
  );

  const syncDbStartErrorBanner =
    userId && syncDbStartError ? (
      <Box
        alignItems="center"
        color="error"
        direction="row"
        gap={3}
        justifyContent="between"
        paddingX={4}
        paddingY={3}
        testID="syncdb-start-error"
        wrap
      >
        <Box flex="grow">
          <Text bold color="inverted">
            Offline sync could not start
          </Text>
          <Text color="inverted" size="sm">
            Your changes can't be saved until it does. {syncDbStartError}
          </Text>
        </Box>
        <Button
          onClick={handleRetrySyncDbStart}
          testID="syncdb-start-retry"
          text="Retry"
          variant="secondary"
        />
      </Box>
    ) : null;

  const content = (
    <SyncConflictsProvider>
      {warningBanner}
      {syncDbStartErrorBanner}
      {/* Always mounted, so the tabs that are still on screen when userId clears (a logout) never
          render without the client. The client itself is stopped and wiped by the session's
          logout; only the user-specific children below wait for a signed-in user. */}
      <SyncDbProvider client={syncDb}>
        {userId ? (
          <>
            <PushTokenRegistrar />
            <SyncLabRuntime />
            <SyncHealthToast
              collectionLabels={{todos: "Todos"}}
              renderConflictsModal={({collection, conflicts, onDismiss, resolve, visible}) => (
                <ConflictSheet
                  conflicts={conflicts}
                  onDismiss={onDismiss}
                  onResolve={resolve}
                  title={
                    collection === "todos"
                      ? "These todos don't match"
                      : collection
                        ? `These ${collection} don't match`
                        : undefined
                  }
                  visible={visible}
                />
              )}
            />
          </>
        ) : null}
        {stack}
      </SyncDbProvider>
    </SyncConflictsProvider>
  );

  const frequencyUserId = profile?.id ?? profile?._id ?? userId;

  // skipFirstLaunch: false so seeded interrupts show on first login; default max 1/session
  // is fine because seed archives legacy all-audience modals and targets staff vs patient.
  const announcementWrapped = userId ? (
    <AnnouncementNavigator
      client={apiClient}
      frequency={{
        skipFirstLaunch: false,
        userId: frequencyUserId,
      }}
    >
      <OpenFeatureBridge>{content}</OpenFeatureBridge>
    </AnnouncementNavigator>
  ) : (
    <OpenFeatureBridge>{content}</OpenFeatureBridge>
  );

  if (userId && !profile?.admin) {
    console.info("[RootLayout] Non-admin user, wrapping with ConsentNavigator", {
      admin: profile?.admin,
      profileLoaded: !!profile,
      userId,
    });
    return (
      <>
        <ThemedStatusBar />
        <ConsentNavigator client={apiClient}>{announcementWrapped}</ConsentNavigator>
      </>
    );
  }

  console.debug("[RootLayout] Skipping ConsentNavigator", {
    admin: profile?.admin,
    profileLoaded: !!profile,
    userId: userId ?? "none",
  });
  return (
    <>
      <ThemedStatusBar />
      {announcementWrapped}
    </>
  );
};

export default RootLayout;
