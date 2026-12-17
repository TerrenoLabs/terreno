/**
 * Request client for every non-synced backend route (`/auth/me`, actions, AI, …).
 * Synced collections go through `syncDb` instead.
 */
import {type ApiClient, type ApiClientConfig, createApiClient} from "@terreno/syncdb/api";
import {appHeaders, baseUrl} from "@terreno/syncdb/config";
import {isWebBearerAuth} from "@/lib/betterAuth";
import {reportApiError} from "@/store/errors";
import {showErrorToast} from "@/store/errorToast";
import {authProvider} from "@/store/syncdb";

/** Report the failure, then tell the user. Signed-out 401s redirect to login, so they don't toast. */
const handleApiError: NonNullable<ApiClientConfig["onError"]> = (error, args): void => {
  reportApiError(error, args);
  if (error.status >= 400 && error.status !== 401) {
    showErrorToast(error, {isDev: __DEV__});
  }
};

export const apiClient: ApiClient = createApiClient({
  authProvider,
  baseUrl,
  // Bearer mode sends the token in `Authorization` and no cookies: a cross-site API answers
  // CORS with `*`, which browsers refuse for a credentialed request.
  credentials: isWebBearerAuth ? "omit" : "include",
  headers: appHeaders,
  onError: handleApiError,
});
