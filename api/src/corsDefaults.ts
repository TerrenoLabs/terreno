import type {SecureDefaultsReporter} from "./secureDefaults";
import type {CorsOrigin} from "./terrenoApp";

/** The caller applies this in production only. An unset, `true` or `"*"` origin lets any site make credentialed requests. */
export const assertSafeCorsOrigin = ({
  corsOrigin,
  reporter,
}: {
  corsOrigin: CorsOrigin | undefined;
  reporter: SecureDefaultsReporter;
}): void => {
  if (corsOrigin !== undefined && corsOrigin !== true && corsOrigin !== "*") {
    return;
  }
  reporter.reportOrThrow({
    code: "cors-wildcard",
    message:
      "corsOrigin is unset or a wildcard, so any origin may make credentialed requests. Set corsOrigin to an explicit origin, list or RegExp.",
  });
};
