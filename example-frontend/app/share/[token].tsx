import {SharedDocumentScreen} from "@terreno/admin-frontend";
import {baseUrl} from "@terreno/syncdb/config";
import {useLocalSearchParams} from "expo-router";
import type React from "react";

/**
 * Public page for an emailed share link. app/_layout.tsx lets signed-out visitors reach `/share`,
 * so the recipient needs no account.
 */
const SharedDocument: React.FC = () => {
  const {token} = useLocalSearchParams<{token?: string | string[]}>();
  const value = Array.isArray(token) ? token[0] : token;
  return <SharedDocumentScreen apiBaseUrl={baseUrl} token={value ?? ""} />;
};

export default SharedDocument;
