/** The web SDK; see `errorTrackingSdk.ts` for why the split is a platform file. */
import * as Sentry from "@sentry/react";
import type {ErrorTrackingSdk} from "./errorTrackingTypes";

export const errorTrackingSdk: ErrorTrackingSdk | undefined = Sentry as unknown as ErrorTrackingSdk;
export const errorTrackingPlatform: "native" | "web" = "web";
