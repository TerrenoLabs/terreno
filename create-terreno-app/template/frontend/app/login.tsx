import {TerrenoLoginScreen, useSession} from "@terreno/syncdb/auth";
import {useLocalSearchParams, useRouter} from "expo-router";
import type React from "react";
import {useCallback} from "react";
import {betterAuthClient, rememberedAccounts} from "@/lib/betterAuth";

/**
 * Renders only the sign-in methods the server's /terreno/methods turns on. A social sign-in
 * returns here (callbackURL), and a failed one brings back ?error=, which the screen maps to
 * guidance without showing the URL's text.
 */
const Login: React.FC = () => {
  const router = useRouter();
  const {refresh} = useSession();
  const {error} = useLocalSearchParams<{error?: string}>();

  const handleSignedIn = useCallback(async (): Promise<void> => {
    // Resolve the new session now instead of waiting for the next session push.
    await refresh();
    router.replace("/(tabs)");
  }, [refresh, router]);

  const handleSignUpPress = useCallback((): void => {
    router.push("/signup");
  }, [router]);

  return (
    <TerrenoLoginScreen
      callbackURL="/login"
      client={betterAuthClient}
      error={error}
      onSignedIn={handleSignedIn}
      onSignUpPress={handleSignUpPress}
      rememberedAccounts={rememberedAccounts}
      rememberIdentity={false}
      title="Welcome"
      trustDeviceDays={30}
    />
  );
};

export default Login;
