import {DocumentUploadRequestScreen} from "@terreno/admin-frontend";
import {baseUrl} from "@terreno/syncdb/config";
import {useLocalSearchParams} from "expo-router";
import type React from "react";

/**
 * Public page for an emailed upload-request link. app/_layout.tsx lets signed-out visitors reach
 * `/upload`, so the recipient needs no account.
 */
const UploadRequest: React.FC = () => {
  const {token} = useLocalSearchParams<{token?: string | string[]}>();
  const value = Array.isArray(token) ? token[0] : token;
  return <DocumentUploadRequestScreen apiBaseUrl={baseUrl} token={value ?? ""} />;
};

export default UploadRequest;
