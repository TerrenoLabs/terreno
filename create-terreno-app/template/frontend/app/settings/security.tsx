import {TerrenoAccountSecurityScreen} from "@terreno/syncdb/auth";
import {useLocalSearchParams} from "expo-router";
import type React from "react";
import {betterAuthClient} from "@/lib/betterAuth";

/**
 * Linked accounts, password, passkeys, two-factor and sessions for the signed-in user. Each card
 * shows only when the server turns its feature on.
 */
const SecurityScreen: React.FC = () => {
  const {error} = useLocalSearchParams<{error?: string}>();
  return (
    <TerrenoAccountSecurityScreen
      callbackURL="/settings/security"
      client={betterAuthClient}
      linkError={error}
      testID="security-screen"
    />
  );
};

export default SecurityScreen;
