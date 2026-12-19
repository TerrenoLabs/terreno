/**
 * The example backend's evidence-sealing public key, pinned here rather than fetched from the
 * server, so the signing specs verify exports the way an outside party would. The example
 * derives its key from `SIGNING_KMS_SECRET`; this is the key for the development default. A run
 * that sets its own secret or `SIGNING_PRIVATE_KEY_PEM` must pin that key through
 * `SIGNING_TRUSTED_KEY_ID` and `SIGNING_TRUSTED_KEY_PEM`.
 */
const DEVELOPMENT_KEY_ID = "example-f27362f7b446337f";
const DEVELOPMENT_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEANPPULtR36vI6SxL4v6OphQGrJ4dQ3k8fyw4pbsDgL5c=\n-----END PUBLIC KEY-----\n";

export const SIGNING_TRUSTED_KEYS: Record<string, string> = {
  [process.env.SIGNING_TRUSTED_KEY_ID ?? DEVELOPMENT_KEY_ID]:
    process.env.SIGNING_TRUSTED_KEY_PEM ?? DEVELOPMENT_KEY_PEM,
};
