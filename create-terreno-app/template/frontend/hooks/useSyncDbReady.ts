import {useSyncExternalStore} from "react";
import {getSyncDbReadySnapshot, subscribeSyncDbReady} from "@/store/syncdb";

/**
 * True once `syncDb.start()` (fired by the root layout after login) has resolved.
 * Disable mutation-triggering controls while this is false: calling mutate() before start()
 * resolves throws.
 */
export const useSyncDbReady = (): boolean => {
  return useSyncExternalStore(subscribeSyncDbReady, getSyncDbReadySnapshot);
};
