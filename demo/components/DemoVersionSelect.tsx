import {Box, SelectField} from "@terreno/ui";
import uiPackage from "@terreno/ui/package.json";
import type React from "react";
import {useCallback, useEffect, useState} from "react";
import {Linking, Platform} from "react-native";

import {
  type DemoVersionManifest,
  defaultDemoMajor,
  demoVersionOptions,
  demoVersionsUrl,
  fetchDemoVersionManifest,
  majorFromVersion,
  versionPageUrl,
} from "../demoVersions";

const BUNDLE_MAJOR = majorFromVersion(uiPackage.version);

type ManifestFetch = Parameters<typeof fetchDemoVersionManifest>[0]["fetchImpl"];

const navigateToVersion = (url: string): void => {
  // Each major is its own deploy; replace this page rather than opening a new tab, and keep the
  // story the reader is on.
  if (Platform.OS === "web" && typeof window !== "undefined") {
    const {hash, pathname, search} = window.location;
    window.location.assign(versionPageUrl({hash, pathname, search, targetUrl: url}));
    return;
  }
  void Linking.openURL(url);
};

interface DemoVersionSelectProps {
  bundleMajor?: number;
  fetchImpl?: ManifestFetch;
  /** Narrow windows show it full width with a title inside the preview settings modal. */
  isCompact?: boolean;
  onNavigate?: (url: string) => void;
  url?: string;
}

/** Header dropdown that jumps to another demo major's deploy. Hidden until versions.json loads. */
export const DemoVersionSelect: React.FC<DemoVersionSelectProps> = ({
  bundleMajor = BUNDLE_MAJOR,
  fetchImpl = fetch,
  isCompact = false,
  onNavigate = navigateToVersion,
  url = demoVersionsUrl(process.env.EXPO_PUBLIC_DEMO_VERSIONS_URL),
}) => {
  const [manifest, setManifest] = useState<DemoVersionManifest | null>(null);

  // Load the manifest after mount: static export SSR has no network, and failure keeps it hidden.
  useEffect(() => {
    let isActive = true;
    void fetchDemoVersionManifest({fetchImpl, url}).then((result): void => {
      if (isActive) {
        setManifest(result);
      }
    });
    return (): void => {
      isActive = false;
    };
  }, [fetchImpl, url]);

  const handleChange = useCallback(
    (value: string): void => {
      const target = manifest?.versions.find((version) => String(version.major) === value);
      if (!target || target.major === bundleMajor) {
        return;
      }
      onNavigate(target.url);
    },
    [bundleMajor, manifest, onNavigate]
  );

  if (!manifest) {
    return null;
  }

  return (
    // The wrapper carries the testID: SelectField's web dropdown trigger does not render one.
    <Box testID="demo-version-select" width={isCompact ? "100%" : 132}>
      <SelectField
        disableSearch
        onChange={handleChange}
        options={demoVersionOptions(manifest)}
        placeholder="Demo version"
        requireValue
        testID="demo-version-select-input"
        title={isCompact ? "Version" : undefined}
        value={String(defaultDemoMajor({bundleMajor, manifest}))}
      />
    </Box>
  );
};
