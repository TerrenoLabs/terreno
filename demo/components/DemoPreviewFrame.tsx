import {Box, ThemeProvider} from "@terreno/ui";
import {useFonts} from "expo-font";
import {useGlobalSearchParams} from "expo-router";
import type React from "react";
import {useEffect} from "react";
import {Platform} from "react-native";

import {DemoPreviewContext} from "../previewContext";
import {PREVIEW_FONTS} from "../previewFonts";
import {previewStateFromQuery} from "../previewState";

export const DemoPreviewFrame: React.FC<{children: React.ReactNode}> = ({children}) => {
  const params = useGlobalSearchParams();
  const state = previewStateFromQuery(params);
  // Native paints a story's first frame in the system font until these load, which made Android
  // goldens flaky. Web already waits on CSS fonts, and holding the story back there stalls
  // Playwright's networkidle on iframe stories. A font that fails still renders in the fallback.
  const [areFontsLoaded, fontError] = useFonts(PREVIEW_FONTS);
  const isReady = Platform.OS === "web" || areFontsLoaded || Boolean(fontError);

  const frameWidth = state.viewport === "full" ? "100%" : Number(state.viewport);
  const background = state.background === "inverse" ? "primary" : "base";

  // Reflect direction and motion on web, and restore document defaults when leaving the preview.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    document.documentElement.dir = state.rtl ? "rtl" : "ltr";
    document.documentElement.dataset.reducedMotion = state.reducedMotion ? "1" : "0";
    return () => {
      document.documentElement.dir = "ltr";
      delete document.documentElement.dataset.reducedMotion;
    };
  }, [state.reducedMotion, state.rtl]);

  // demo-preview-root is what story checks wait for, so on native it mounts once fonts are ready.
  if (!isReady) {
    return <Box flex="grow" height="100%" testID="demo-preview-loading" width="100%" />;
  }

  return (
    <DemoPreviewContext.Provider value={state}>
      <ThemeProvider colorScheme={state.theme}>
        <Box flex="grow" height="100%" testID="demo-preview-root" width="100%">
          <Box
            color={state.background === "transparent" ? undefined : background}
            flex="grow"
            height="100%"
            maxWidth={frameWidth}
            testID="demo-preview-frame"
            width={frameWidth}
          >
            {children}
          </Box>
        </Box>
      </ThemeProvider>
    </DemoPreviewContext.Provider>
  );
};
