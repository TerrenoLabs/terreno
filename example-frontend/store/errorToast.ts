/**
 * Toast for a failed API request: the error title, with `<code> · <requestId>` beneath it so a
 * user can quote the id to support. In dev builds the server's fix hint follows on a second line.
 */
import type {ApiError} from "@terreno/syncdb/api";
import {GlobalToast} from "@terreno/ui/ToastNotifications";

const ERROR_TOAST_DURATION_MS = 8000;
const FALLBACK_CODE = "error";

/** The toast detail line: `<code> · <requestId>`, plus the hint on a second line in dev. */
const subtitleFor = (error: ApiError, isDev: boolean): string => {
  const code = error.data.code ?? FALLBACK_CODE;
  const base = error.requestId ? `${code} · ${error.requestId}` : code;
  if (isDev && error.hint) {
    return `${base}\n${error.hint}`;
  }
  return base;
};

export const showErrorToast = (error: ApiError, {isDev}: {isDev: boolean}): void => {
  if (!GlobalToast?.show) {
    return;
  }
  const title = error.data.title || error.message;
  // Runs inside the request client's onError: a toast that fails to render must not replace the
  // request's ApiError with its own exception.
  try {
    GlobalToast.show(title, {
      data: {
        size: "lg",
        subtitle: subtitleFor(error, isDev),
        testID: "error-toast",
        title,
        variant: "error",
      },
      duration: ERROR_TOAST_DURATION_MS,
    });
  } catch (toastError) {
    console.warn("Could not show the error toast", toastError);
  }
};
