import {createBetterAuthClient, createRememberedAccountsStore} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import Constants from "expo-constants";

const getAppScheme = (): string => {
  const expoExtra = Constants.expoConfig?.extra;
  return expoExtra?.scheme ?? "terreno-template-app";
};

/**
 * Expo-ready Better Auth client (SecureStore on native, AsyncStorage on web). Feeds
 * `SessionProvider` (app/_layout.tsx) and the shared auth provider in store/syncdb.ts.
 * The client features match the auth suite backend/src/utils/betterAuthConfig.ts turns on. The
 * login screen shows the two-factor step itself, so twoFactor needs no redirect.
 */
export const betterAuthClient = createBetterAuthClient({
  baseURL: baseUrl,
  features: {
    lastLoginMethod: true,
    multiSession: true,
    passkey: true,
    twoFactor: true,
  },
  scheme: getAppScheme(),
  storagePrefix: "terreno-template-app",
});

/**
 * Accounts signed in on this device, for the login screen's "Continue as" cards. Only the sign-in
 * method is kept; pass `rememberIdentity: true` to also keep name, masked email and avatar.
 */
export const rememberedAccounts = createRememberedAccountsStore({rememberIdentity: false});
