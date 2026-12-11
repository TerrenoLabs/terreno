import {Platform} from "react-native";
import {getAnnouncementAppVersion, getAnnouncementBuildVersion} from "./announcementBuildVersion";

export type AnnouncementPlatform = "android" | "ios" | "web";

export const getAnnouncementPlatform = (): AnnouncementPlatform => {
  if (Platform.OS === "ios") {
    return "ios";
  }
  if (Platform.OS === "android") {
    return "android";
  }
  return "web";
};

/** `platform`, `version` (build number), and `appVersion` (semver) query params the announcement routes filter by. */
export const buildAnnouncementParams = (): {
  appVersion?: string;
  platform: AnnouncementPlatform;
  version?: number;
} => {
  const version = getAnnouncementBuildVersion();
  const appVersion = getAnnouncementAppVersion();
  return {
    platform: getAnnouncementPlatform(),
    ...(version === undefined ? {} : {version}),
    ...(appVersion === undefined ? {} : {appVersion}),
  };
};
